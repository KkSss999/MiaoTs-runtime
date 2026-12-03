import { DEFAULT_COMPACTION_SETTINGS, type CompactionSettings } from '../core';
import type { CompactionPolicy } from '../contracts';

export type { CompactionDetails, CompactionPolicy, CompactionSettingsOverride } from '../contracts';

/**
 * Legacy MiaoTs budgets scaled to the model's context window.
 *
 * These helpers remain for older callers. Runtime compaction uses the routed
 * window and output budget with exact route overrides.
 *
 * `reserve` must cover the summarization prompt plus its output; `keepRecent`
 * is how much of the tail survives a compaction untouched.
 */
export interface CompactionBudget {
  /** Space kept free for the summarization call itself. */
  reserveTokens: number;
  /** Recent tokens retained verbatim after a compaction. */
  keepRecentTokens: number;
}

/** Stable request route captured before an operation starts. */
export interface CompactionRouteSnapshot {
  providerId: string;
  modelId: string;
  api: string;
  contextWindow: number;
  maxOutputTokens: number;
  thinkingLevel: string;
}

export type CompactionReason = 'manual' | 'threshold' | 'overflow' | 'length';

/**
 * Fraction of the window held back for the summarization prompt and its reply.
 *
 * On a 200K window, 16384 tokens is approximately 8%.
 */
const RESERVE_RATIO = 0.08;
const MIN_RESERVE = 256;
const MAX_RESERVE = 16384;

/** Fraction of the window kept verbatim after compaction. */
const KEEP_RATIO = 0.16;
const MIN_KEEP = 256;
/**
 * The reserve may never eat more than this share of the window.
 *
 * Beyond this there is no room for a tail worth keeping, and the empirical
 * check in `ContextManager` (does the summary actually shrink the request?)
 * takes over from static thresholds.
 */
const MIN_USABLE_RATIO = 0.5;

/**
 * How much of the transcript a *manual* compact keeps verbatim.
 *
 * A share of the transcript rather than of the window, and that distinction is the
 * whole point. `keepRecentTokens` is derived from the window — 20000 tokens on a
 * 1M-token model — so on a session that has not filled its window it is a number the
 * transcript never reaches, the cut lands at zero, and there is nothing to
 * summarize. That is what `/compact` used to do on any session smaller than its
 * window: nothing at all, silently.
 *
 * A floor as well, because a quarter of a very short transcript is not a tail worth
 * keeping — and below the floor there is nothing worth folding either, so the cut
 * still lands at zero and the transcript is handed back untouched.
 */
const MANUAL_KEEP_RATIO = 0.25;
const MIN_MANUAL_KEEP = 200;

/**
 * The tail a manual compact retains, for a transcript of this size.
 *
 * Never more than the automatic path would keep, so asking for a compact cannot
 * retain more history than compaction would have kept on its own.
 */
export function manualKeepRecentTokens(transcriptTokens: number, automaticKeep: number): number {
  if (!Number.isFinite(transcriptTokens) || transcriptTokens <= 0) return 0;
  return Math.min(
    automaticKeep,
    Math.max(MIN_MANUAL_KEEP, Math.round(transcriptTokens * MANUAL_KEEP_RATIO)),
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function compactionBudgetFor(contextWindow: number, maxOutputTokens = 0): CompactionBudget {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    return {
      reserveTokens: DEFAULT_COMPACTION_SETTINGS.reserveTokens,
      keepRecentTokens: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
    };
  }

  const reserveTokens = clamp(Math.round(contextWindow * RESERVE_RATIO), MIN_RESERVE, MAX_RESERVE);
  // The tail has to fit *alongside* the reserve. On a small window an absolute
  // floor for `keep` can exceed what is left, which would leave nothing worth
  // summarizing — and a summary that replaces almost nothing can end up bigger
  // than the history it removed.
  const usable = Math.max(0, contextWindow - reserveTokens);
  const keepRecentTokens = Math.min(
    Math.max(
      MIN_KEEP,
      Math.floor(
        (contextWindow - requestOutputBudget(contextWindow, maxOutputTokens)) * KEEP_RATIO,
      ),
    ),
    usable,
  );

  return { reserveTokens, keepRecentTokens };
}

/** Legacy threshold retained for older callers; runtime compaction uses a reserve threshold. */
export const COMPACT_AT_RATIO = 0.85;

/** Resolve an output upper bound that leaves room for input and request framing. */
export function requestOutputBudget(contextWindow: number, configuredOutput: number): number {
  const requested =
    Number.isFinite(configuredOutput) && configuredOutput > 0 ? configuredOutput : 32_768;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return requested;
  return Math.max(1, Math.min(Math.floor(requested), Math.floor(contextWindow) - 1));
}

/**
 * The token count at which a projected request should be compacted.
 *
 * Returns `Infinity` for a window that cannot be measured, so an unknown window
 * disables compaction rather than compacting on every turn.
 */
export function compactionTriggerTokens(
  contextWindow: number,
  maxOutputTokens = 0,
  absoluteLimit = Number.POSITIVE_INFINITY,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return Number.POSITIVE_INFINITY;
  const reserve = Math.min(65_536, Math.max(256, Math.floor(contextWindow * 0.08)));
  return Math.max(
    0,
    Math.min(
      Math.round(contextWindow * COMPACT_AT_RATIO),
      contextWindow - requestOutputBudget(contextWindow, maxOutputTokens) - reserve,
      absoluteLimit,
    ),
  );
}

/** Legacy scaled-budget helper retained for older callers. Runtime uses `resolveCompactionSettings`. */
export function compactionSettingsFor(
  contextWindow: number,
  overrides: Partial<CompactionBudget> = {},
  maxOutputTokens = 0,
): CompactionSettings {
  const budget = { ...compactionBudgetFor(contextWindow, maxOutputTokens), ...overrides };
  const usable = contextWindow - budget.reserveTokens;
  return {
    // Below this the window cannot hold a summary plus a meaningful tail, so
    // compacting would cost a model call to make the request no smaller.
    enabled:
      Number.isFinite(contextWindow) &&
      contextWindow > 0 &&
      usable >= contextWindow * MIN_USABLE_RATIO,
    reserveTokens: budget.reserveTokens,
    keepRecentTokens: budget.keepRecentTokens,
  };
}

/** Resolve routed headroom and retention, preserving explicit host overrides. */
export function resolveCompactionSettings(
  contextWindow: number,
  route:
    | (Pick<CompactionRouteSnapshot, 'providerId' | 'modelId'> & { maxOutputTokens?: number })
    | undefined,
  policy: CompactionPolicy = {},
  legacyBudget: Partial<CompactionBudget> = {},
): import('../core').CompactionSettings {
  const modelOverride = route
    ? policy.modelOverrides?.[`${route.providerId}/${route.modelId}`]
    : undefined;
  const enabled = modelOverride?.enabled ?? policy.enabled ?? true;
  const reserveTokens =
    modelOverride?.reserveTokens ?? policy.reserveTokens ?? legacyBudget.reserveTokens ?? 65_536;
  const keepRecentTokens =
    modelOverride?.keepRecentTokens ??
    policy.keepRecentTokens ??
    legacyBudget.keepRecentTokens ??
    (Number.isFinite(contextWindow)
      ? Math.max(0, Math.floor((contextWindow - (route?.maxOutputTokens ?? 0)) * 0.16))
      : 0);
  if (typeof enabled !== 'boolean') throw new Error('COMPACTION_ENABLED_INVALID');
  if (!Number.isSafeInteger(reserveTokens) || reserveTokens < 0)
    throw new Error('COMPACTION_RESERVE_INVALID');
  if (!Number.isSafeInteger(keepRecentTokens) || keepRecentTokens < 0)
    throw new Error('COMPACTION_KEEP_RECENT_INVALID');
  return {
    enabled: Number.isFinite(contextWindow) && contextWindow > 0 && enabled,
    reserveTokens,
    keepRecentTokens,
  };
}

export function piCompactionTriggerTokens(
  contextWindow: number,
  reserveTokens: number,
  absoluteLimit = Number.POSITIVE_INFINITY,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return Number.POSITIVE_INFINITY;
  if (!Number.isSafeInteger(reserveTokens) || reserveTokens < 0)
    throw new Error('COMPACTION_RESERVE_INVALID');
  const limit = Number.isFinite(absoluteLimit)
    ? Math.max(0, absoluteLimit)
    : Number.POSITIVE_INFINITY;
  return Math.min(contextWindow - reserveTokens, limit);
}

/** Optional host policy uses the current route's actual window and output budget. */
export function compactionPolicyTriggerTokens(
  contextWindow: number,
  reserveTokens: number,
  maxOutputTokens: number,
  route: Pick<CompactionRouteSnapshot, 'providerId' | 'modelId'> | undefined,
  policy: CompactionPolicy = {},
  absoluteLimit = Number.POSITIVE_INFINITY,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return Number.POSITIVE_INFINITY;
  if (!Number.isSafeInteger(reserveTokens) || reserveTokens < 0)
    throw new Error('COMPACTION_RESERVE_INVALID');
  const override = route
    ? policy.modelOverrides?.[`${route.providerId}/${route.modelId}`]
    : undefined;
  const fraction = override?.triggerFraction ?? policy.triggerFraction ?? 0.85;
  const reserveOutput = override?.reserveOutputTokens ?? policy.reserveOutputTokens ?? false;
  if (fraction !== undefined && (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1))
    throw new Error('COMPACTION_TRIGGER_FRACTION_INVALID');
  if (typeof reserveOutput !== 'boolean') throw new Error('COMPACTION_OUTPUT_RESERVE_INVALID');
  if (reserveOutput && (!Number.isFinite(maxOutputTokens) || maxOutputTokens < 0))
    throw new Error('COMPACTION_OUTPUT_BUDGET_INVALID');
  return Math.floor(
    Math.min(
      contextWindow * fraction,
      reserveOutput ? Math.max(0, contextWindow - maxOutputTokens) : Number.POSITIVE_INFINITY,
      Number.isFinite(absoluteLimit) ? Math.max(0, absoluteLimit) : Number.POSITIVE_INFINITY,
    ),
  );
}
