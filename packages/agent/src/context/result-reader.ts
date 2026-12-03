import { Type } from 'typebox';
import type { AgentTool } from '../core/protocol';
import type { ContextResultStore } from './spill';

/** Framework context recovery, bound by the host to one Session's result store. */
export function createContextResultReader(
  store: ContextResultStore,
  options: { images?: boolean | (() => boolean) } = {},
): AgentTool {
  return {
    name: 'context_result_read',
    label: 'Read retained context result',
    description:
      "Read a retained tool result by its exact result id. This reader only accesses this conversation's retained context results. Select kind image for a saved image when available. Use nextOffset to continue text; ids are opaque and are not filesystem paths.",
    parameters: Type.Object(
      {
        id: Type.String({ minLength: 1, maxLength: 512 }),
        kind: Type.Optional(Type.Union([Type.Literal('text'), Type.Literal('image')])),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 8192 })),
      },
      { additionalProperties: false },
    ),
    executionMode: 'parallel',
    replay: 'safe',
    execute: async (
      _callId,
      args: { id: string; kind?: 'text' | 'image'; offset?: number; limit?: number },
      signal,
    ) => {
      signal?.throwIfAborted();
      if (
        !args.id ||
        args.id.length > 512 ||
        !Number.isSafeInteger(args.offset ?? 0) ||
        (args.offset ?? 0) < 0 ||
        !Number.isSafeInteger(args.limit ?? 8192) ||
        (args.limit ?? 8192) < 1 ||
        (args.limit ?? 8192) > 8192
      )
        throw new Error('CONTEXT_RESULT_READ_INVALID');
      if (args.kind === 'image') {
        if (args.offset !== undefined || args.limit !== undefined)
          throw new Error('CONTEXT_RESULT_IMAGE_RANGE_UNSUPPORTED');
        const canSeeImages =
          typeof options.images === 'function' ? options.images() : options.images === true;
        if (!canSeeImages || !store.readImage) throw new Error('CONTEXT_RESULT_IMAGE_UNAVAILABLE');
        const image = await store.readImage(args.id);
        signal?.throwIfAborted();
        if (!image || !image.base64 || !image.mimeType)
          throw new Error('CONTEXT_RESULT_IMAGE_NOT_FOUND');
        return {
          content: [{ type: 'image', data: image.base64, mimeType: image.mimeType }],
          details: { id: args.id, kind: 'image', mimeType: image.mimeType, pixelsIncluded: true },
        };
      }
      const value = await store.read(args.id);
      signal?.throwIfAborted();
      const offset = args.offset ?? 0,
        limit = args.limit ?? 8192;
      if (offset > value.length) throw new Error('CONTEXT_RESULT_OFFSET_INVALID');
      const text = value.slice(offset, offset + limit),
        end = offset + text.length;
      const details = {
        id: args.id,
        offset,
        totalChars: value.length,
        text,
        complete: end >= value.length,
        ...(end < value.length ? { nextOffset: end } : {}),
      };
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
    },
  };
}
