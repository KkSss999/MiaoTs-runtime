// Framework dependency slice; preserves legacy persisted shapes during adoption.
/**
 * Model retry policy.
 *
 * The provider SDK used by the executor already implements backoff (honouring
 * `retry-after`, retrying 408/409/429/5xx and transport errors, sleeping
 * abortably). What it does not decide is the budget. Model-system owns the
 * policy, the classification of a failure, and the abortable backoff used by
 * its own transport, so one rule applies to every protocol.
 */
export interface ModelRetryPolicy {
  /** Retries after the initial attempt. The initial call never counts. */
  maxRetries: number;
  /**
   * Cap on a provider-requested delay. Above this the request fails immediately
   * instead of sleeping, so a `retry-after: 3600` cannot hang a run.
   */
  maxRetryDelayMs: number;
  /** Base backoff for a retry the provider did not schedule. */
  baseDelayMs: number;
  /** Ceiling for the exponential backoff. */
  maxDelayMs: number;
}

export const DEFAULT_MODEL_RETRY: ModelRetryPolicy = {
  maxRetries: 2,
  maxRetryDelayMs: 60_000,
  baseDelayMs: 250,
  maxDelayMs: 8_000,
};

/** Merge caller overrides onto the defaults, ignoring non-finite values. */
export function resolveRetryPolicy(
  overrides: Partial<ModelRetryPolicy> | undefined,
): ModelRetryPolicy {
  const pick = (value: number | undefined, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : fallback;
  return {
    maxRetries: pick(overrides?.maxRetries, DEFAULT_MODEL_RETRY.maxRetries),
    maxRetryDelayMs: pick(overrides?.maxRetryDelayMs, DEFAULT_MODEL_RETRY.maxRetryDelayMs),
    baseDelayMs: pick(overrides?.baseDelayMs, DEFAULT_MODEL_RETRY.baseDelayMs),
    maxDelayMs: pick(overrides?.maxDelayMs, DEFAULT_MODEL_RETRY.maxDelayMs),
  };
}

/** Transport failures the engine can classify. Raw provider errors keep their code. */
export interface ModelFailureSignal {
  /** HTTP status, when the transport observed one. */
  status?: number;
  /** Provider-requested delay from `retry-after` / `retry-after-ms`. */
  retryAfterMs?: number;
  /** Transport-level classification for failures without an HTTP status. */
  code?: string;
  message?: string;
}

export type ModelFailureClassification =
  | { retryable: true; delayMs: number; reason: string }
  | { retryable: false; reason: string };

/** Statuses that mean a retry may be attempted. */
const RETRYABLE_STATUS = new Set([408, 409, 425, 429]);

/** Transport codes that are worth one more attempt. */
const RETRYABLE_CODES = new Set(['NETWORK', 'TRANSPORT', 'TIMEOUT']);

/**
 * Decide whether a failed attempt may be retried and how long to wait.
 *
 * A provider asking for a longer delay than `maxRetryDelayMs` is not retried at
 * all: sleeping through an hour-long `retry-after` is worse than surfacing the
 * error. A 4xx that is not throttling is never retried.
 */
export function classifyFailure(
  failure: ModelFailureSignal,
  policy: ModelRetryPolicy,
  attempt: number,
): ModelFailureClassification {
  const status = failure.status;
  const retryableByStatus = status !== undefined && (RETRYABLE_STATUS.has(status) || status >= 500);
  const retryableByCode = failure.code !== undefined && RETRYABLE_CODES.has(failure.code);
  if (!retryableByStatus && !retryableByCode) {
    return { retryable: false, reason: status !== undefined ? 'HTTP_STATUS' : 'CALL_FAILED' };
  }
  if (failure.retryAfterMs !== undefined) {
    if (failure.retryAfterMs > policy.maxRetryDelayMs) {
      return { retryable: false, reason: 'RETRY_DELAY_EXCEEDS_CAP' };
    }
    return {
      retryable: true,
      delayMs: Math.max(0, failure.retryAfterMs),
      reason: 'PROVIDER_DELAY',
    };
  }
  const exponential = policy.baseDelayMs * 2 ** Math.max(0, attempt);
  return {
    retryable: true,
    delayMs: Math.min(policy.maxDelayMs, exponential),
    reason: retryableByStatus ? 'HTTP_STATUS' : 'TRANSPORT',
  };
}

/** Abortable sleep used between attempts. A cancelled run must not wait. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal && signal.aborted) return Promise.reject(abortError(signal));
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      if (signal) reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('MODEL_CALL_ABORTED');
  error.name = 'AbortError';
  return error;
}
