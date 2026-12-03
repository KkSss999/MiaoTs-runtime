// Framework dependency slice; preserves legacy persisted shapes during adoption.
import {
  addUsage,
  contextTokensOf,
  type MiaoCostUsage,
  type MiaoSessionUsage,
  type MiaoUsage,
} from '../contracts/agent/usage';

import type { CanonicalUsageWire } from './canonical';

/** Token/cost numbers as a provider reported them, before normalisation. */
export interface ModelUsageFields extends Partial<Omit<CanonicalUsageWire, 'costUsd'>> {
  /**
   * Whether `inputTokens` includes the cached prompt tokens.
   *
   * Provider wire formats report `prompt_tokens` including the cached subset, so
   * that is the default. An adapter with already-narrow input passes `false`.
   */
  inputIncludesCache?: boolean;
  cost?: Partial<MiaoCostUsage>;
  costUsd?: number;
}

const count = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/**
 * Normalise provider usage into the one shape the runtime, session state and UI share.
 *
 * Miao's `tokens.input` excludes cached prompt tokens whereas providers count
 * them in `prompt_tokens`; the subtraction happens here so no caller re-derives it.
 * `reasoning` is a subset of `output`.
 */
export function normalizeUsage(fields: ModelUsageFields): MiaoUsage {
  const cacheRead = count(fields.cacheReadTokens);
  const promptTokens = count(fields.inputTokens);
  const input =
    fields.inputIncludesCache === false ? promptTokens : Math.max(0, promptTokens - cacheRead);
  const output = count(fields.outputTokens);
  const cacheWrite = count(fields.cacheWriteTokens);
  const reasoning = Math.min(count(fields.reasoningTokens), output);
  const reportedTotal = count(fields.totalTokens);
  const total = reportedTotal > 0 ? reportedTotal : input + cacheRead + cacheWrite + output;
  const costTotal = fields.costUsd !== undefined ? fields.costUsd : count(fields.cost?.total);
  return {
    tokens: { input, output, cacheRead, cacheWrite, reasoning, total },
    cost: {
      input: fields.cost?.input ?? 0,
      output: fields.cost?.output ?? 0,
      cacheRead: fields.cost?.cacheRead ?? 0,
      cacheWrite: fields.cost?.cacheWrite ?? 0,
      total: Number.isFinite(costTotal) ? costTotal : 0,
    },
  };
}

/** USD estimate from a per-million-token price, used only when the provider bills nothing. */
export function estimateCost(
  usage: MiaoUsage,
  pricePerMillion: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
): MiaoCostUsage {
  const perMillion = (tokens: number, price: number | undefined): number =>
    (tokens / 1_000_000) * (price ?? 0);
  return {
    input: perMillion(usage.tokens.input, pricePerMillion.input),
    output: perMillion(usage.tokens.output, pricePerMillion.output),
    cacheRead: perMillion(usage.tokens.cacheRead, pricePerMillion.cacheRead),
    cacheWrite: perMillion(usage.tokens.cacheWrite, pricePerMillion.cacheWrite),
    total:
      perMillion(usage.tokens.input, pricePerMillion.input) +
      perMillion(usage.tokens.output, pricePerMillion.output) +
      perMillion(usage.tokens.cacheRead, pricePerMillion.cacheRead) +
      perMillion(usage.tokens.cacheWrite, pricePerMillion.cacheWrite),
  };
}

/** Fill an estimated cost only when the provider did not report one. */
export function withEstimatedCost(
  usage: MiaoUsage,
  pricePerMillion:
    | { input: number; output: number; cacheRead?: number; cacheWrite?: number }
    | undefined,
): MiaoUsage {
  if (!pricePerMillion || usage.cost.total > 0) return usage;
  const cost = estimateCost(usage, pricePerMillion);
  return cost.total > 0 ? { ...usage, cost } : usage;
}

/**
 * Whether a turn's usage should count.
 *
 * Providers skip aborted and failed turns when deciding what is in context, and
 * so does Miao, so `contextTokens` and provider compaction agree.
 */
export function isCountableUsage(usage: MiaoUsage): boolean {
  return contextTokensOf(usage.tokens) > 0;
}

/**
 * Fold one assistant turn into the session total.
 *
 * `contextTokens` is replaced (it describes the transcript *now*), while `total`
 * accumulates (it describes what the session has cost).
 */
export function accrueUsage(
  session: MiaoSessionUsage,
  turn: MiaoUsage,
  contextWindow?: number,
): MiaoSessionUsage {
  return {
    total: addUsage(session.total, turn),
    lastTurn: turn,
    contextTokens: contextTokensOf(turn.tokens),
    contextWindow: contextWindow ?? session.contextWindow,
    turns: session.turns + 1,
    ...(session.compactionOperations !== undefined
      ? { compactionOperations: session.compactionOperations }
      : {}),
  };
}
