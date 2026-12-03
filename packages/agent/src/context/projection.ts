import type { AgentMessage } from '../core';
import type { ContextState, ModelUsage } from '../contracts';
import type { CompactionDetails } from './settings';
import { contextArrayHash } from './fingerprint';

/** Versioned provider projection; the original transcript remains authoritative. */
export interface ContextProjection {
  version: 1;
  startIndex: number;
  sourceCount: number;
  sourceHash: string;
  summary?: {
    through: number;
    text: string;
    tokensBefore: number;
    timestamp: number;
    details?: CompactionDetails;
    usage?: ModelUsage;
  };
  replacements: Array<{ index: number; message: AgentMessage }>;
  nextPruneAt?: number;
  state: ContextState;
}

/** Local accounting metadata does not change model-visible source identity. */
export function transcriptHash(messages: readonly AgentMessage[], count = messages.length): string {
  return contextArrayHash(messages, count, (message) =>
    'content' in message
      ? {
          role: message.role,
          content: message.content,
          ...(message.role === 'toolResult'
            ? {
                toolCallId: message.toolCallId,
                toolName: message.toolName,
                isError: message.isError,
              }
            : {}),
        }
      : message,
  );
}

/** Reject unknown versions, changed source prefixes and invalid persisted positions. */
export function readProjection(
  value: unknown,
  messages: readonly AgentMessage[],
  startIndex: number,
): ContextProjection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const p = value as ContextProjection;
  const active = messages.slice(startIndex);
  if (
    p.version !== 1 ||
    p.startIndex !== startIndex ||
    !Number.isInteger(p.sourceCount) ||
    p.sourceCount < 0 ||
    p.sourceCount > active.length ||
    p.sourceHash !== transcriptHash(active.slice(0, p.sourceCount)) ||
    !Array.isArray(p.replacements) ||
    !p.state ||
    typeof p.state !== 'object'
  )
    return undefined;
  if (
    p.summary &&
    (!Number.isInteger(p.summary.through) ||
      p.summary.through < 1 ||
      p.summary.through > p.sourceCount ||
      typeof p.summary.text !== 'string' ||
      !p.summary.text.trim() ||
      !Number.isFinite(p.summary.tokensBefore) ||
      p.summary.tokensBefore < 0 ||
      !Number.isFinite(p.summary.timestamp))
  )
    return undefined;
  if (
    p.summary?.details &&
    (!Array.isArray(p.summary.details.readFiles) ||
      !p.summary.details.readFiles.every((value) => typeof value === 'string') ||
      !Array.isArray(p.summary.details.modifiedFiles) ||
      !p.summary.details.modifiedFiles.every((value) => typeof value === 'string'))
  )
    return undefined;
  if (p.summary?.usage && !validMiaoUsage(p.summary.usage)) return undefined;
  const seen = new Set<number>();
  for (const entry of p.replacements) {
    if (!entry || typeof entry !== 'object') return undefined;
    if (
      !Number.isInteger(entry.index) ||
      entry.index < 0 ||
      entry.index >= p.sourceCount ||
      seen.has(entry.index)
    )
      return undefined;
    seen.add(entry.index);
    const raw = active[entry.index];
    if (
      !entry.message ||
      entry.message.role !== raw?.role ||
      !('content' in entry.message) ||
      !(typeof entry.message.content === 'string' || Array.isArray(entry.message.content))
    )
      return undefined;
    if (
      raw.role === 'toolResult' &&
      (entry.message.role !== 'toolResult' ||
        entry.message.toolCallId !== raw.toolCallId ||
        entry.message.toolName !== raw.toolName)
    )
      return undefined;
  }
  if (p.nextPruneAt !== undefined && (!Number.isFinite(p.nextPruneAt) || p.nextPruneAt < 0))
    return undefined;
  for (const key of [
    'compactions',
    'elidedObservations',
    'summarizedMessages',
    'tokensBefore',
    'tokensAfter',
  ] as const) {
    if (!Number.isFinite(p.state[key]) || p.state[key] < 0) return undefined;
  }
  if (typeof p.state.summarized !== 'boolean') return undefined;
  if (
    p.state.lastCompaction &&
    (!Number.isFinite(p.state.lastCompaction.boundaryMessageIndex) ||
      !Number.isFinite(p.state.lastCompaction.at) ||
      !Number.isFinite(p.state.lastCompaction.tokensBefore) ||
      !Number.isFinite(p.state.lastCompaction.tokensAfter) ||
      !Number.isFinite(p.state.lastCompaction.summarizedMessages) ||
      !Number.isFinite(p.state.lastCompaction.elidedObservations) ||
      (p.state.lastCompaction.outcome !== undefined &&
        !['compacted', 'no-op', 'failed', 'cancelled'].includes(p.state.lastCompaction.outcome)))
  )
    return undefined;
  return structuredClone(p);
}

function validMiaoUsage(value: ModelUsage): boolean {
  return Boolean(
    value &&
    typeof value === 'object' &&
    value.tokens &&
    value.cost &&
    Object.values(value.tokens).every((token) => Number.isFinite(token) && token >= 0) &&
    Object.values(value.cost).every((cost) => Number.isFinite(cost) && cost >= 0),
  );
}
