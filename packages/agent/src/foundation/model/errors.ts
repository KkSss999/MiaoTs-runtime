// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { ModelFailureSignal } from './retry';

/** Stable error codes; the runtime maps these onto its own user-facing errors. */
export type ModelErrorCode =
  | 'MODEL_NOT_CONFIGURED'
  | 'MODEL_PROTOCOL_UNSUPPORTED'
  | 'MODEL_REQUEST_INVALID'
  | 'MODEL_TRANSPORT_FAILED'
  | 'MODEL_CALL_FAILED'
  | 'MODEL_CALL_ABORTED'
  | 'MODEL_STREAM_INCOMPLETE'
  | 'MODEL_INPUT_UNAVAILABLE'
  | 'MODEL_OUTPUT_UNWRITABLE';

/** Failure raised by model-system. Keeps transport evidence without exposing a provider SDK. */
export class ModelCallError extends Error {
  readonly code: ModelErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly retryable: boolean;
  constructor(
    code: ModelErrorCode,
    message: string,
    options: { status?: number; retryAfterMs?: number; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'ModelCallError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    this.retryable = options.retryable ?? false;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }

  /** The fields the retry classifier needs, without leaking the concrete error type. */
  failureSignal(): ModelFailureSignal {
    return {
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.retryable ? { code: 'TRANSPORT' } : {}),
    };
  }
}

/** Raised by a transport when the provider answered with a non-success HTTP status. */
export class ModelTransportError extends ModelCallError {
  constructor(
    message: string,
    options: { status?: number; retryAfterMs?: number; retryable?: boolean; cause?: unknown } = {},
  ) {
    super('MODEL_TRANSPORT_FAILED', message, options);
    this.name = 'ModelTransportError';
  }
}

/** Read the failure evidence out of any thrown value. */
export function failureSignalOf(error: unknown): ModelFailureSignal & { code?: string } {
  if (error instanceof ModelCallError) {
    return {
      ...error.failureSignal(),
      code: error.code === 'MODEL_TRANSPORT_FAILED' && error.retryable ? 'TRANSPORT' : undefined,
    };
  }
  if (error instanceof Error && error.name === 'AbortError') return {};
  if (
    error instanceof Error &&
    /fetch failed|network|ECONN|ENOTFOUND|socket/i.test(error.message)
  ) {
    return { code: 'NETWORK' };
  }
  return {};
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message));
}
