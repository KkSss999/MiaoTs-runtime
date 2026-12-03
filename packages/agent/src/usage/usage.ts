import type { Usage } from '../foundation/contracts/model-protocol';
import { emptySessionUsage, emptyUsage, type MiaoUsage } from '../foundation/contracts/agent/usage';
import { accrueUsage, isCountableUsage, normalizeUsage } from '../foundation/model/usage';

/**
 * Native model usage -> Miao usage.
 *
 * The native protocol reports a cache breakdown beside an `input` that excludes it, so
 * the adapter says so instead of letting the generic provider path subtract the
 * cache twice. The folding and context arithmetic live in
 * the framework model service and are shared with the generic model engine.
 */
export function toMiaoUsage(usage: Usage): MiaoUsage {
  return normalizeUsage({
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    reasoningTokens: usage.reasoning,
    totalTokens: usage.totalTokens,
    inputIncludesCache: false,
    cost: usage.cost,
  });
}

export { accrueUsage, isCountableUsage };
export { emptySessionUsage, emptyUsage };
