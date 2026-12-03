import { contextHash } from './fingerprint';
import type { AgentMessage } from '../core';
import type { Message, ImageContent } from '../model/native/types';
import type { ContextResultStore } from './spill';

/** Persist before replacing bytes; failures leave the original available to the caller. */
export async function retainMessageImages(
  messages: readonly AgentMessage[],
  store?: ContextResultStore,
): Promise<void> {
  if (!store?.saveImage || !store.readImage || !store.recoveryAvailable) return;
  for (const [position, message] of messages.entries()) {
    if (
      message.role === 'assistant' ||
      !('content' in message) ||
      typeof message.content === 'string'
    )
      continue;
    for (const [index, part] of message.content.entries()) {
      if (part.type !== 'image' || part.reference || !part.data) continue;
      const reference = await store.saveImage(part.data, part.mimeType);
      message.content = message.content.map((current, at) =>
        at === index
          ? {
              ...part,
              bytes: part.data.length,
              reference,
              // Checkpoint replay can rebuild messages from inline originals each turn.
              imageOccurrence:
                part.imageOccurrence ??
                contextHash([
                  message.role,
                  message.timestamp,
                  message.role === 'toolResult' ? message.toolCallId : null,
                  position,
                  index,
                ]),
              data: '',
            }
          : current,
      );
    }
  }
}

/** Bounded request copies; originals and recovery handles remain in the transcript. */
export async function prepareRequestImages(
  messages: Iterable<Message>,
  store?: ContextResultStore,
  maxImages = 50,
  maxBytes = 20 * 1024 * 1024,
  omitted: readonly string[] = [],
): Promise<Map<string, ImageContent | string>> {
  const parts: ImageContent[] = [];
  const toolKeys = new Set<string>();
  const userKeys = new Set<string>();
  const freshKeys = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'toolResult') freshKeys.clear();
    if (message.role === 'assistant' || typeof message.content === 'string') continue;
    for (const part of message.content) {
      if (part.type !== 'image') continue;
      const key = imageKey(part);
      parts.push(part);
      if (message.role === 'user') userKeys.add(key);
      else {
        freshKeys.add(key);
        if (part.reference) toolKeys.add(key);
      }
    }
  }
  for (const key of userKeys) toolKeys.delete(key);
  const result = new Map<string, ImageContent | string>();
  const prior = new Set(omitted);
  let bytes = 0;
  let retained = 0;
  let byteOverflow = false;
  let toolCount = 0,
    toolBytes = 0;
  // Retain a newest suffix, as one deterministic projection, rather than changing raw history.
  for (const part of [...parts].reverse()) {
    const key = imageKey(part);
    let image = part;
    const tool = toolKeys.has(key);
    const fresh = tool && freshKeys.has(key);
    const countLimit = tool && !fresh ? 1 : maxImages;
    // Historical pixels have already reached the model; larger originals remain explicitly recoverable.
    const byteLimit = tool && !fresh ? 1024 * 1024 : maxBytes;
    if (
      (prior.has(key) && !fresh) ||
      (tool ? toolCount : retained) >= countLimit ||
      (tool ? toolBytes : bytes) >= byteLimit
    ) {
      if (!result.has(key))
        result.set(
          key,
          `[Retained image ${part.reference ?? 'in conversation history'}; pixels omitted from this request. ${part.reference ? `Use context_result_read with id ${JSON.stringify(part.reference)} and kind "image" to recover it.` : ''}]`,
        );
      continue;
    }
    if (part.reference) {
      const read = store?.readRequestImage ?? store?.readImage;
      if (!read) throw new Error('CONTEXT_IMAGE_RECOVERY_UNAVAILABLE');
      const saved = await read.call(store, part.reference);
      if (!saved) throw new Error('CONTEXT_IMAGE_NOT_FOUND');
      image = { type: 'image', data: saved.base64, mimeType: saved.mimeType };
    }
    if ((tool ? toolBytes : bytes) + image.data.length > byteLimit) {
      if (!result.has(key))
        result.set(
          key,
          `[Retained image ${part.reference ?? 'from inline history'}; pixels omitted from this request. ${part.reference ? `Use context_result_read with id ${JSON.stringify(part.reference)} and kind "image" to inspect the saved original.` : 'The inline original remains in conversation history.'}]`,
        );
      if (tool) toolCount = countLimit;
      else {
        byteOverflow = true;
        retained = maxImages;
      }
    } else {
      if (tool) {
        toolBytes += image.data.length;
        toolCount++;
      } else {
        bytes += image.data.length;
        retained++;
      }
      // The same original may occur repeatedly; an earlier omission must not hide a recent read.
      if (!result.has(key)) result.set(key, image);
    }
  }
  const activeCount = parts.filter(
    (part) => !toolKeys.has(imageKey(part)) && !prior.has(imageKey(part)),
  ).length;
  const countTarget =
    activeCount > maxImages ? Math.max(1, maxImages - Math.min(10, maxImages - 1)) : maxImages;
  const byteTarget = byteOverflow
    ? Math.max(0, maxBytes - Math.min(10 * 1024 * 1024, maxBytes / 2))
    : maxBytes;
  const selected = [...result].filter(
    (entry): entry is [string, ImageContent] =>
      typeof entry[1] !== 'string' && !toolKeys.has(entry[0]),
  );
  let selectedBytes = selected.reduce((sum, [, part]) => sum + part.data.length, 0);
  let selectedCount = selected.length;
  for (const [key, part] of selected.reverse()) {
    if (selectedCount <= countTarget && selectedBytes <= byteTarget) break;
    const source = parts.find((image) => imageKey(image) === key)!;
    result.set(
      key,
      `[Retained image ${source.reference ?? 'in conversation history'}; pixels omitted from this request.${source.reference ? ` Recover with context_result_read id=${JSON.stringify(source.reference)} kind="image".` : ''}]`,
    );
    selectedCount--;
    selectedBytes -= part.data.length;
  }
  return result;
}

export function projectRequestImages(
  messages: readonly Message[],
  images: ReadonlyMap<string, ImageContent | string>,
): Message[] {
  const budgets = { user: { bytes: 0, count: 0 }, tool: { bytes: 0, count: 0 } };
  const projected = [...messages].reverse().map((message) =>
    message.role === 'assistant' || typeof message.content === 'string'
      ? message
      : {
          ...message,
          content: [...message.content]
            .reverse()
            .map((part) => {
              if (part.type !== 'image') return part;
              const value = images.get(imageKey(part));
              if (value === undefined) throw new Error('CONTEXT_IMAGE_NOT_PREPARED');
              if (typeof value === 'string') return { type: 'text' as const, text: value };
              const budget = budgets[message.role === 'toolResult' ? 'tool' : 'user'];
              if (++budget.count > 50 || budget.bytes + value.data.length > 20 * 1024 * 1024)
                return {
                  type: 'text' as const,
                  text: `[Image omitted from request; original ${part.reference ?? 'in conversation history'} is retained.]`,
                };
              budget.bytes += value.data.length;
              return value;
            })
            .reverse(),
        },
  );
  return projected.reverse();
}

function imageKey(part: ImageContent): string {
  return contextHash([part.reference ?? part.data, part.imageOccurrence ?? null]);
}
