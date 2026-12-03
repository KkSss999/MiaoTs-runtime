import {
  createCompactionSummaryMessage,
  isUnconfirmedOwnerAnswer,
  type AgentMessage,
} from '../core';
import type { ContextState, CompactionPressure, ModelUsage } from '../contracts';
import { contextHash } from './fingerprint';
import { estimateMessageTokens } from './estimate';
import { BatchContextPruner, type ObservationPrunePolicy } from './batch-prune';
import { readProjection, transcriptHash, type ContextProjection } from './projection';
import {
  compactionBudgetFor,
  resolveCompactionSettings,
  compactionPolicyTriggerTokens,
  type CompactionBudget,
  type CompactionDetails,
  type CompactionPolicy,
  type CompactionReason,
  type CompactionRouteSnapshot,
} from './settings';

/**
 * Fold an older span of the transcript into a summary.
 *
 * Injected so tests exercise the policy without a provider. Returning
 * `undefined` means "could not summarize"; the caller must then keep the
 * original history rather than drop it.
 */
export type Summarizer = (
  messages: readonly AgentMessage[],
  previousSummary: string | undefined,
  signal?: AbortSignal,
  request?: CompactionSummaryRequest,
) => Promise<string | CompactionSummaryResult | undefined>;

export interface CompactionSummaryRequest {
  operationId: number;
  reason: CompactionReason;
  part: 'combined' | 'history' | 'turn-prefix';
  route: CompactionRouteSnapshot;
  settings: import('../core').CompactionSettings;
  instructions?: string;
  details: CompactionDetails;
}
export interface CompactionSummaryResult {
  text?: string;
  usage?: ModelUsage;
  failureCode?: string;
}
export interface CompactionOperationInfo {
  operationId: number;
  reason: CompactionReason;
  outcome: 'compacted' | 'no-op' | 'failed' | 'cancelled';
  selectedStartIndex: number;
  selectedEndIndex: number;
  retainedStartIndex: number;
  instructionsHash?: string;
  failureCode?: string;
  summaryUsage?: ModelUsage;
}
export interface CompactionStartInfo {
  operationId: number;
  reason: CompactionReason;
  instructionsHash?: string;
  pressure?: CompactionPressure;
}

export interface ContextTransformInfo {
  pressure?: CompactionPressure;
  tokensBefore: number;
  tokensAfter: number;
  summarizedMessages: number;
  elidedObservations: number;
  summaryChars: number;
  summarized: boolean;
  /** Raw transcript index of the first message left outside the new summary. */
  boundaryMessageIndex?: number;
  /**
   * The fold was asked for rather than triggered.
   *
   * Carried so a *request* always gets an answer. An automatic fold that finds
   * nothing needs no announcement; a person who typed `/compact` and saw nothing at
   * all cannot tell that from a command that failed, and the two look identical.
   */
  requested: boolean;
  compaction?: CompactionOperationInfo;
}

export interface ContextManagerOptions {
  /**
   * The model's context window. Read lazily because a session can hot-swap
   * models, which changes the budget without rebuilding the agent.
   */
  contextWindow: () => number;
  maxOutputTokens?: () => number;
  absoluteLimitTokens?: () => number;
  requestOverheadTokens?: () => number;
  requestPressureTokens?: (messages: readonly AgentMessage[]) => number | undefined;
  pruneAtTokens?: number;
  keepRecentImages?: number;
  summarize?: Summarizer;
  /** Threshold overrides, mainly for tests. */
  budget?: Partial<CompactionBudget>;
  /** Host-defined observation pruning; absent leaves tool results unchanged. */
  observationPrune?: ObservationPrunePolicy;
  /**
   * Fraction by which a summary must shrink the projected request to be worth
   * keeping. Guards against a summary that is larger than the history it
   * replaces, which happens when the cut leaves very little to summarize.
   */
  minReduction?: number;
  compaction?: CompactionPolicy;
  now?: () => number;
}

interface StandingPlan {
  /** Index into the raw transcript of the first message NOT covered by the summary. */
  rawThrough: number;
  /** Content identity survives worker serialization and detects edits anywhere in the prefix. */
  sourceHash: string;
  summary: string;
  details: CompactionDetails;
  usage?: ModelUsage;
  /** Estimated tokens the transcript had when the summary was produced. */
  tokensBefore: number;
  timestamp: number;
}

export interface PendingCompactionRequest {
  reason: CompactionReason;
  instructions?: string;
}

const EMPTY_STATE: ContextState = {
  compactions: 0,
  elidedObservations: 0,
  summarizedMessages: 0,
  tokensBefore: 0,
  tokensAfter: 0,
  summarized: false,
};

/**
 * Tokens the *projected* transcript would occupy.
 *
 * Deliberately a plain content estimate rather than a provider receipt
 * `estimateContextTokens`, which trusts the usage block on the most recent
 * assistant message. That block describes the request the provider saw *before*
 * this transform, so after a compaction it still reports the old, larger size —
 * it would re-trigger compaction on every subsequent turn and would report a
 * "tokens after" that never drops. Summing content measures the transcript we
 * are actually about to send, which is what the decision is about.
 *
 * Provider-reported context size is tracked separately on the session usage,
 * where it belongs.
 */
function estimate(messages: readonly AgentMessage[]): number {
  let tokens = 0;
  for (const message of messages) tokens += estimateMessageTokens(message);
  return tokens;
}

function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('ABORTED'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('ABORTED'));
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Index of the earliest message of the tail we want to keep verbatim.
 *
 * Prefer a user boundary; within one assignment, use a completed tool batch.
 * Never leave a tool result in the tail whose call was summarized away. Return
 * zero when there is no safe prefix that leaves the requested recent tail.
 */
export function findCompactionCutIndex(
  messages: readonly AgentMessage[],
  keepRecentTokens: number,
): number {
  return findCompactionCutPlan(messages, keepRecentTokens).index;
}

export interface CompactionCutPlan {
  index: number;
  turnStartIndex?: number;
}

/** Boundaries that do not split a call from its results. */
export function compactionCutPoints(messages: readonly AgentMessage[], startIndex = 0): number[] {
  // Even a user notice may be interleaved with a tool batch. Only boundaries
  // with no outstanding call are safe, regardless of the next message's role.
  const pending = new Set<string>(),
    safe = new Set<number>(),
    settled = new Set<number>();
  for (let index = startIndex; index < messages.length; index++) {
    const message = messages[index]!;
    if (!pending.size && message.role !== 'toolResult') safe.add(index);
    if (
      message.role === 'assistant' &&
      message.stopReason !== 'error' &&
      message.stopReason !== 'aborted'
    )
      for (const part of message.content) {
        if (part.type === 'toolCall') pending.add(part.id);
      }
    if (message.role === 'toolResult') {
      pending.delete(message.toolCallId);
      if (!pending.size && messages[index + 1]?.role !== 'toolResult') settled.add(index + 1);
    }
  }
  return [...new Set([...safe, ...settled])]
    .filter((index) => index > startIndex)
    .sort((a, b) => a - b);
}

/** Select a user boundary when possible, splitting an oversized current turn at a safe assistant boundary. */
export function findCompactionCutPlan(
  messages: readonly AgentMessage[],
  keepRecentTokens: number,
  startIndex = 0,
): CompactionCutPlan {
  const cutPoints = compactionCutPoints(messages, startIndex);
  let tokens = 0,
    cut = cutPoints[0] ?? startIndex;
  let exceeded = false;
  for (let index = messages.length - 1; index > startIndex; index--) {
    tokens += estimateMessageTokens(messages[index]!);
    if (tokens >= keepRecentTokens) {
      exceeded = true;
      cut =
        cutPoints.find((candidate) => candidate >= index) ??
        cutPoints[cutPoints.length - 1] ??
        startIndex;
      break;
    }
  }
  if (!exceeded) return { index: startIndex };
  const split = messages[cut]?.role !== 'user';
  if (!split) return { index: cut };
  for (let index = cut - 1; index >= startIndex; index--)
    if (messages[index]?.role === 'user') return { index: cut, turnStartIndex: index };
  return { index: cut };
}

/**
 * Miao's context-management policy.
 *
 * Runs as the native `transformContext` hook, which is a pure projection: whatever it
 * returns is sent to the provider, while the agent's transcript stays intact. So
 * folding history here never destroys it.
 *
 * Two layers, cheapest first:
 *  1. host-selected stale observations become one-line tombstones (no LLM call);
 *  2. if the transcript is still over budget, an older prefix ending at a settled tool boundary is
 *     replaced by a `compactionSummary` message the native model adapter projects into context.
 *
 * If summarization fails, the pruned history is returned untouched. Losing
 * history silently would be worse than a provider-side context error.
 */
export class ContextManager {
  /**
   * Called after every transform. Assignable after construction so the agent
   * that owns the manager can attach its event/state reporting.
   */
  onTransform?: (info: ContextTransformInfo) => void;

  /**
   * Called when a summarization is about to run, before the model call.
   *
   * Separate from `onTransform` because it fires *before* the expensive part rather
   * than after it: this is the moment there is something to show the user, and
   * `context-compacted` is the moment there is nothing left to wait for.
   */
  onCompacting?: (pressure?: CompactionPressure) => void;
  onCompactionStart?: (info: CompactionStartInfo) => void;

  onPruned?: (info: { observations: number; images: number }) => void;
  private readonly pruner = new BatchContextPruner();
  private standing?: StandingPlan;
  /** Older messages stay visible but are omitted from provider requests. */
  private contextStartIndex = 0;
  private state: ContextState = { ...EMPTY_STATE };
  /** An explicit compact/recovery request; consumed by the next owned transform. */
  private forceNext?: PendingCompactionRequest;
  private generation = 0;
  private operationSequence = 0;
  private transforms: Promise<unknown> = Promise.resolve();
  private decision?: CompactionPressure;

  constructor(private readonly options: ContextManagerOptions) {
    const policy = options.observationPrune;
    if (
      policy &&
      (!policy.toolName.trim() ||
        !policy.notice.trim() ||
        !Number.isSafeInteger(policy.keep) ||
        policy.keep < 0)
    )
      throw new Error('CONTEXT_OBSERVATION_POLICY_INVALID');
  }

  getBoundaryIndex(): number {
    return this.contextStartIndex + (this.standing?.rawThrough ?? 0);
  }

  getState(): ContextState {
    return { ...this.state };
  }

  getCompactionTriggerTokens(): number | null {
    return this.decision?.triggerTokens ?? null;
  }

  snapshot(messages: readonly AgentMessage[]): ContextProjection {
    const active = messages.slice(this.contextStartIndex);
    return {
      version: 1,
      startIndex: this.contextStartIndex,
      sourceCount: active.length,
      sourceHash: transcriptHash(active),
      ...this.pruner.snapshot(active),
      state: this.getState(),
      ...(this.standing
        ? {
            summary: {
              through: this.standing.rawThrough,
              text: this.standing.summary,
              tokensBefore: this.standing.tokensBefore,
              timestamp: this.standing.timestamp,
              details: structuredClone(this.standing.details),
              ...(this.standing.usage ? { usage: structuredClone(this.standing.usage) } : {}),
            },
          }
        : {}),
    };
  }

  restore(value: unknown, messages: readonly AgentMessage[]): boolean {
    const projection = readProjection(value, messages, this.contextStartIndex);
    if (!projection) return false;
    const active = messages.slice(this.contextStartIndex);
    this.pruner.restore(active, projection.replacements, projection.nextPruneAt);
    this.state = projection.state;
    this.operationSequence = Math.max(
      this.operationSequence,
      projection.state.lastCompaction?.operationId ?? 0,
    );
    this.standing = projection.summary
      ? {
          rawThrough: projection.summary.through,
          summary: projection.summary.text,
          tokensBefore: projection.summary.tokensBefore,
          timestamp: projection.summary.timestamp,
          sourceHash: transcriptHash(active.slice(0, projection.summary.through)),
          details: structuredClone(
            projection.summary.details ?? { readFiles: [], modifiedFiles: [] },
          ),
          ...(projection.summary.usage ? { usage: structuredClone(projection.summary.usage) } : {}),
        }
      : undefined;
    return true;
  }

  /** Drop the standing summary (a new conversation begins). */
  reset(): void {
    this.generation++;
    this.standing = undefined;
    this.pruner.reset();
    this.contextStartIndex = 0;
    this.state = { ...EMPTY_STATE };
    this.forceNext = undefined;
  }

  startAt(messageIndex: number): void {
    this.generation++;
    this.pruner.reset();
    this.contextStartIndex = Math.max(0, Math.floor(messageIndex));
    this.standing = undefined;
    this.state = { ...EMPTY_STATE };
    this.forceNext = undefined;
  }

  /**
   * Compact on the next request, however full the transcript is.
   *
   * A manual compact is a request to fold history *now*, not a claim that history
   * is too large — so it bypasses the automatic trigger and nothing else. The
   * empirical check further down still applies: if the summary would not actually
   * shrink the request, the original history is kept and the state reports that
   * nothing was summarized. Being asked for explicitly is not a reason to accept a
   * summary that makes the request bigger.
   *
   * One-shot, because `transform` runs once per request and clears it.
   */
  compactNow(request: PendingCompactionRequest = { reason: 'manual' }): void {
    this.forceNext = { ...request };
  }

  async transform(
    messages: readonly AgentMessage[],
    signal?: AbortSignal,
    route?: CompactionRouteSnapshot,
    exactPressure?: (messages: readonly AgentMessage[]) => Promise<number>,
    requestImagesBudgeted = false,
  ): Promise<AgentMessage[]> {
    const routeSnapshot = route ? { ...route } : undefined;
    const operation = this.transforms.then(async () => {
      const generation = this.generation;
      const active = messages.slice(Math.min(this.contextStartIndex, messages.length));
      const checkpoint = this.pruner.snapshot(active);
      try {
        return await this.transformOnce(
          messages,
          signal,
          routeSnapshot,
          exactPressure,
          requestImagesBudgeted,
        );
      } catch (error) {
        if (generation === this.generation)
          this.pruner.restore(active, checkpoint.replacements, checkpoint.nextPruneAt);
        throw error;
      }
    });
    this.transforms = operation.catch(() => undefined);
    return operation;
  }

  private async transformOnce(
    messages: readonly AgentMessage[],
    signal?: AbortSignal,
    route?: CompactionRouteSnapshot,
    exactPressure?: (messages: readonly AgentMessage[]) => Promise<number>,
    requestImagesBudgeted = false,
  ): Promise<AgentMessage[]> {
    const forced = this.forceNext;
    this.forceNext = undefined;
    const generation = this.generation;
    const active = messages.slice(Math.min(this.contextStartIndex, messages.length));
    const operationRoute = route
      ? { ...route }
      : {
          providerId: 'unknown',
          modelId: 'unknown',
          api: 'unknown',
          contextWindow: this.options.contextWindow(),
          maxOutputTokens: this.options.maxOutputTokens?.() ?? 0,
          thinkingLevel: 'off',
        };
    const window = operationRoute.contextWindow;
    const maxOutputTokens = operationRoute.maxOutputTokens;
    const settings = resolveCompactionSettings(
      window,
      operationRoute,
      this.options.compaction,
      this.options.budget,
    );

    // A reset transcript invalidates the standing summary.
    if (
      this.standing &&
      (this.standing.rawThrough > active.length ||
        transcriptHash(active.slice(0, this.standing.rawThrough)) !== this.standing.sourceHash)
    ) {
      this.standing = undefined;
    }

    const overhead = this.options.requestOverheadTokens?.() ?? 0;
    const pressure = (view: readonly AgentMessage[]): number | Promise<number> => {
      signal?.throwIfAborted();
      if (exactPressure) {
        return (async () => {
          const count = await abortable(exactPressure(view), signal);
          signal?.throwIfAborted();
          if (generation !== this.generation) throw new Error('CONTEXT_PREPARATION_STALE');
          return count;
        })();
      }
      const estimated = estimate(view) + overhead;
      const measured = this.options.requestPressureTokens?.(view);
      return measured !== undefined && Number.isFinite(measured)
        ? Math.max(estimated, measured)
        : estimated;
    };
    const resolvedTrigger = compactionPolicyTriggerTokens(
      window,
      settings.reserveTokens,
      maxOutputTokens,
      operationRoute,
      this.options.compaction,
      this.options.absoluteLimitTokens?.(),
    );
    const configuredKeep =
      this.options.compaction?.modelOverrides?.[
        `${operationRoute.providerId}/${operationRoute.modelId}`
      ]?.keepRecentTokens ??
      this.options.compaction?.keepRecentTokens ??
      this.options.budget?.keepRecentTokens;
    if (
      configuredKeep === undefined &&
      Number.isFinite(resolvedTrigger) &&
      settings.keepRecentTokens >= resolvedTrigger
    )
      settings.keepRecentTokens = Math.floor(resolvedTrigger / 2);
    const trigger =
      !settings.enabled || settings.keepRecentTokens >= resolvedTrigger
        ? Infinity
        : resolvedTrigger;
    const pruneAt = this.options.pruneAtTokens ?? trigger * 0.6;
    let pruned = this.pruner.project(active);
    const projectedBefore = this.standing
      ? [
          this.summaryMessage(this.standing.summary, this.standing.tokensBefore),
          ...pruned.slice(this.standing.rawThrough),
        ]
      : pruned;
    const before = pressure(projectedBefore);
    const beforePressure = typeof before === 'number' ? before : await before;
    if (this.pruner.shouldPrune(beforePressure, pruneAt)) {
      const checkpoint = this.pruner.snapshot(active);
      try {
        const info = this.pruner.prune(
          active.slice(this.standing?.rawThrough ?? 0),
          this.options.observationPrune,
          requestImagesBudgeted ? Infinity : this.options.keepRecentImages,
          this.standing?.rawThrough ?? 0,
        );
        pruned = this.pruner.project(active);
        const after = this.standing
          ? [
              this.summaryMessage(this.standing.summary, this.standing.tokensBefore),
              ...pruned.slice(this.standing.rawThrough),
            ]
          : pruned;
        this.pruner.didPrune(await pressure(after), pruneAt);
        if (info.observations || info.images) this.onPruned?.(info);
      } catch (error) {
        if (generation === this.generation)
          this.pruner.restore(active, checkpoint.replacements, checkpoint.nextPruneAt);
        throw error;
      }
    }

    const effective = this.standing
      ? [
          this.summaryMessage(this.standing.summary, this.standing.tokensBefore),
          ...pruned.slice(this.standing.rawThrough),
        ]
      : pruned;

    const effectiveTokens =
      !exactPressure && effective === projectedBefore ? beforePressure : await pressure(effective);
    const tokensBefore = effectiveTokens;
    const retainedTokens =
      forced?.reason === 'manual' || forced?.reason === 'overflow' ? 0 : settings.keepRecentTokens;
    this.decision = {
      contextWindow: window,
      triggerTokens: Number.isFinite(trigger) ? trigger : null,
      requestTokensBefore: effectiveTokens,
      maxOutputTokens,
      keepRecentTokens: retainedTokens,
    };
    const threshold = settings.enabled && effectiveTokens >= trigger;
    const reason = forced?.reason ?? (threshold ? 'threshold' : undefined);
    if (!reason) {
      signal?.throwIfAborted();
      return this.report(effective, active, {
        tokensBefore: await pressure(active),
        requestTokensAfter: effectiveTokens,
        summarizedMessages: 0,
        elidedObservations: countElided(active, pruned, this.options.observationPrune),
        requested: false,
      });
    }

    const operationId = ++this.operationSequence;
    const instructionsHash = forced?.instructions ? contextHash(forced.instructions) : undefined;
    const baseInfo: CompactionOperationInfo = {
      operationId,
      reason,
      outcome: 'no-op',
      selectedStartIndex: this.contextStartIndex + (this.standing?.rawThrough ?? 0),
      selectedEndIndex: this.contextStartIndex + (this.standing?.rawThrough ?? 0),
      retainedStartIndex: this.contextStartIndex + (this.standing?.rawThrough ?? 0),
      ...(instructionsHash ? { instructionsHash } : {}),
    };
    const startInfo: CompactionStartInfo = {
      operationId,
      reason,
      ...(instructionsHash ? { instructionsHash } : {}),
      pressure: this.decision,
    };
    this.onCompactionStart?.(startInfo);
    this.onCompacting?.(this.decision);
    const finish = (
      outcome: CompactionOperationInfo['outcome'],
      failureCode?: string,
      summaryUsage?: ModelUsage,
      selectedEndIndex = baseInfo.selectedEndIndex,
      retainedStartIndex = baseInfo.retainedStartIndex,
    ) =>
      this.report(effective, active, {
        tokensBefore,
        requestTokensAfter: effectiveTokens,
        summarizedMessages: 0,
        elidedObservations: countElided(active, pruned, this.options.observationPrune),
        requested: reason === 'manual',
        compaction: {
          ...baseInfo,
          outcome,
          selectedEndIndex,
          retainedStartIndex,
          ...(failureCode ? { failureCode } : {}),
          ...(summaryUsage ? { summaryUsage } : {}),
        },
      });

    if (signal?.aborted) {
      const result = finish('cancelled', 'ABORTED');
      signal.throwIfAborted();
      return result;
    }

    const from = this.standing?.rawThrough ?? 0;
    const cutPlan = findCompactionCutPlan(pruned, retainedTokens, from);
    const cut = cutPlan.index;
    baseInfo.selectedStartIndex = this.contextStartIndex + from;
    baseInfo.selectedEndIndex = this.contextStartIndex + cut;
    baseInfo.retainedStartIndex = this.contextStartIndex + cut;
    if (cut <= from) return finish('no-op', 'NO_SAFE_CUT');
    const summarize = this.options.summarize;
    if (!summarize) return finish('no-op', 'SUMMARY_UNAVAILABLE');

    const historyMessages = pruned.slice(from, cut);
    const details = extractCompactionDetails(this.standing?.details, historyMessages);
    const request: CompactionSummaryRequest = {
      operationId,
      reason,
      part: 'combined',
      route: operationRoute,
      settings,
      ...(forced?.instructions ? { instructions: forced.instructions } : {}),
      details,
    };
    let summaryUsage: ModelUsage | undefined;
    const invokeSummary = async (
      span: readonly AgentMessage[],
      previous: string | undefined,
      part: CompactionSummaryRequest['part'],
    ): Promise<CompactionSummaryResult> => {
      const response = await abortable(
        summarize(
          span.filter(
            (message) =>
              !isUnconfirmedOwnerAnswer(message) &&
              !(
                message.role === 'assistant' &&
                (message.stopReason === 'error' || message.stopReason === 'aborted')
              ),
          ),
          previous,
          signal,
          { ...request, part },
        ),
        signal,
      );
      return typeof response === 'string' ? { text: response } : (response ?? {});
    };
    let summary = '';
    try {
      const response = await invokeSummary(historyMessages, this.standing?.summary, 'combined');
      summaryUsage = response.usage;
      if (!response.text?.trim())
        return finish(
          response.failureCode ? 'failed' : 'no-op',
          response.failureCode ?? 'EMPTY_SUMMARY',
          summaryUsage,
        );
      summary = response.text.trim();
    } catch {
      if (signal?.aborted) {
        const result = finish('cancelled', 'ABORTED', summaryUsage);
        signal.throwIfAborted();
        return result;
      }
      return finish('failed', 'SUMMARY_FAILED', summaryUsage);
    }

    if (signal?.aborted) {
      const result = finish('cancelled', 'ABORTED', summaryUsage);
      signal.throwIfAborted();
      return result;
    }
    if (generation !== this.generation) return finish('cancelled', 'CONTEXT_STALE', summaryUsage);
    summary += formatCompactionDetails(details);

    const plan = {
      rawThrough: cut,
      sourceHash: transcriptHash(active.slice(0, cut)),
      summary,
      tokensBefore,
      timestamp: this.options.now?.() ?? Date.now(),
      details,
      ...(summaryUsage ? { usage: summaryUsage } : {}),
    };
    const compacted = [
      this.summaryMessage(plan.summary, plan.tokensBefore, plan.timestamp),
      ...pruned.slice(cut),
    ];

    // A summary is only worth its cost if it actually shrinks the request. A
    // cut that leaves almost nothing to summarize produces a summary larger
    // than the history it replaced, which would grow the context every turn.
    let projected: number;
    try {
      projected = await pressure(compacted);
    } catch (error) {
      finish(
        signal?.aborted ? 'cancelled' : 'failed',
        signal?.aborted ? 'ABORTED' : 'REQUEST_COUNT_FAILED',
        summaryUsage,
      );
      throw error;
    }
    const minReduction = this.options.minReduction ?? 0;
    if (projected >= effectiveTokens * (1 - minReduction)) {
      return finish('no-op', 'SUMMARY_DID_NOT_SHRINK', summaryUsage);
    }

    this.standing = plan;

    return this.report(compacted, active, {
      tokensBefore,
      requestTokensAfter: projected,
      summarizedMessages: cut - from,
      elidedObservations: countElided(active, pruned, this.options.observationPrune),
      requested: reason === 'manual',
      boundaryMessageIndex: this.contextStartIndex + cut,
      compaction: {
        ...baseInfo,
        outcome: 'compacted',
        selectedEndIndex: this.contextStartIndex + cut,
        retainedStartIndex: this.contextStartIndex + cut,
        ...(instructionsHash ? { instructionsHash } : {}),
        ...(summaryUsage ? { summaryUsage } : {}),
      },
    });
  }

  private summaryMessage(
    summary: string,
    tokensBefore: number,
    timestamp = this.standing?.timestamp,
  ): AgentMessage {
    return createCompactionSummaryMessage(
      summary,
      tokensBefore,
      timestamp ?? this.options.now?.() ?? Date.now(),
    ) as AgentMessage;
  }

  private report(
    result: AgentMessage[],
    raw: readonly AgentMessage[],
    info: {
      tokensBefore: number;
      summarizedMessages: number;
      elidedObservations: number;
      requested: boolean;
      boundaryMessageIndex?: number;
      compaction?: CompactionOperationInfo;
      requestTokensAfter?: number;
    },
  ): AgentMessage[] {
    void raw;
    const tokensAfter = estimate(result);
    const summaryChars = this.standing?.summary.length ?? 0;

    if (info.summarizedMessages > 0 || info.compaction) {
      const compactedAt = this.options.now?.() ?? Date.now();
      const marker = info.compaction
        ? {
            boundaryMessageIndex: info.boundaryMessageIndex ?? info.compaction.retainedStartIndex,
            at: compactedAt,
            requested: info.requested,
            reason: info.compaction.reason,
            operationId: info.compaction.operationId,
            outcome: info.compaction.outcome,
            selectedStartIndex: info.compaction.selectedStartIndex,
            selectedEndIndex: info.compaction.selectedEndIndex,
            retainedStartIndex: info.compaction.retainedStartIndex,
            ...(info.compaction.instructionsHash
              ? { instructionsHash: info.compaction.instructionsHash }
              : {}),
            ...(info.compaction.failureCode ? { failureCode: info.compaction.failureCode } : {}),
            ...(info.compaction.summaryUsage ? { summaryUsage: info.compaction.summaryUsage } : {}),
            tokensBefore: info.tokensBefore,
            tokensAfter,
            summarizedMessages: info.summarizedMessages,
            elidedObservations: info.elidedObservations,
          }
        : info.boundaryMessageIndex !== undefined
          ? {
              boundaryMessageIndex: info.boundaryMessageIndex,
              at: compactedAt,
              requested: info.requested,
              tokensBefore: info.tokensBefore,
              tokensAfter,
              summarizedMessages: info.summarizedMessages,
              elidedObservations: info.elidedObservations,
            }
          : undefined;
      this.state = {
        ...this.state,
        compactions: this.state.compactions + (info.summarizedMessages > 0 ? 1 : 0),
        summarizedMessages: info.summarizedMessages,
        elidedObservations: info.elidedObservations,
        tokensBefore: info.tokensBefore,
        tokensAfter,
        summarized: Boolean(this.standing),
        ...(marker ? { lastCompaction: marker } : {}),
      };
    } else if (info.elidedObservations > 0 || this.state.summarized) {
      this.state = {
        ...this.state,
        elidedObservations: info.elidedObservations,
        tokensBefore: info.tokensBefore,
        tokensAfter,
        summarized: Boolean(this.standing),
      };
    }

    this.onTransform?.({
      tokensBefore: info.tokensBefore,
      tokensAfter,
      ...(this.decision
        ? {
            pressure: {
              ...this.decision,
              requestTokensAfter:
                info.requestTokensAfter ??
                Math.max(
                  estimate(result) + (this.options.requestOverheadTokens?.() ?? 0),
                  this.options.requestPressureTokens?.(result) ?? 0,
                ),
            },
          }
        : {}),
      summarizedMessages: info.summarizedMessages,
      elidedObservations: info.elidedObservations,
      summaryChars,
      summarized: Boolean(this.standing),
      requested: info.requested,
      ...(info.boundaryMessageIndex !== undefined
        ? { boundaryMessageIndex: info.boundaryMessageIndex }
        : {}),
      ...(info.compaction ? { compaction: structuredClone(info.compaction) } : {}),
    });

    return result;
  }
}

function extractCompactionDetails(
  previous: CompactionDetails | undefined,
  messages: readonly AgentMessage[],
): CompactionDetails {
  const readFiles = new Set(previous?.readFiles ?? []),
    modifiedFiles = new Set(previous?.modifiedFiles ?? []);
  for (const message of messages) {
    if (
      message.role !== 'assistant' ||
      message.stopReason === 'error' ||
      message.stopReason === 'aborted'
    )
      continue;
    for (const part of message.content) {
      if (
        part.type !== 'toolCall' ||
        !part.arguments ||
        typeof part.arguments !== 'object' ||
        Array.isArray(part.arguments)
      )
        continue;
      const path = (part.arguments as Record<string, unknown>).path;
      if (typeof path !== 'string' || !path.trim()) continue;
      if (part.name === 'file_read' || part.name === 'read') readFiles.add(path);
      if (
        part.name === 'file_write' ||
        part.name === 'file_edit' ||
        part.name === 'write' ||
        part.name === 'edit'
      )
        modifiedFiles.add(path);
    }
  }
  for (const path of modifiedFiles) readFiles.delete(path);
  return { readFiles: [...readFiles].sort(), modifiedFiles: [...modifiedFiles].sort() };
}

function formatCompactionDetails(details: CompactionDetails): string {
  const sections = [
    details.readFiles.length ? `<read-files>\n${details.readFiles.join('\n')}\n</read-files>` : '',
    details.modifiedFiles.length
      ? `<modified-files>\n${details.modifiedFiles.join('\n')}\n</modified-files>`
      : '',
  ].filter(Boolean);
  return sections.length ? `\n\n${sections.join('\n\n')}` : '';
}

/** How many observations the pruner shortened in this pass. */
function countElided(
  original: readonly AgentMessage[],
  pruned: readonly AgentMessage[],
  policy?: ObservationPrunePolicy,
): number {
  let count = 0;
  for (let index = 0; index < original.length; index += 1) {
    const message = original[index];
    if (
      message?.role === 'toolResult' &&
      message.toolName === policy?.toolName &&
      message !== pruned[index] &&
      pruned[index] !== undefined
    )
      count += 1;
  }
  return count;
}

export { compactionBudgetFor };
