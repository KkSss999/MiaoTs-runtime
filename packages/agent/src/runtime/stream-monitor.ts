/**
 * Stream activity monitor with inactivity timeout.
 *
 * Wraps the model event stream to detect when the provider stops sending data but
 * hasn't closed the connection. This is distinct from HTTP-level timeout:
 * the connection may be established, but the SSE stream goes quiet.
 */

export interface StreamMonitorOptions {
  /**
   * Maximum time (ms) between stream events before declaring inactivity.
   * Resets on every text_delta, thinking_delta, or structural event.
   */
  inactivityTimeoutMs: number;

  /**
   * Total maximum duration (ms) for the entire stream, regardless of activity.
   * Includes all retries if the stream is retried externally.
   */
  totalTimeoutMs?: number;

  /**
   * AbortSignal for external cancellation (e.g., user abort).
   */
  signal?: AbortSignal;

  /**
   * Called when inactivity timeout fires.
   */
  onInactivityTimeout?: () => void;

  /**
   * Called when total timeout fires.
   */
  onTotalTimeout?: () => void;
}

export interface StreamActivity {
  lastActivityAt: number;
  totalElapsedMs: number;
  eventCount: number;
}

/**
 * Create an AbortController that fires on stream inactivity or total timeout.
 *
 * Usage:
 * ```ts
 * const monitor = createStreamMonitor({
 *   inactivityTimeoutMs: 30_000,
 *   totalTimeoutMs: 180_000,
 * });
 *
 * const stream = models.streamSimple(model, context, {
 *   signal: monitor.signal,
 *   ...
 * });
 *
 * for await (const event of stream) {
 *   monitor.reportActivity(); // Reset inactivity timer
 *   // ... process event
 * }
 *
 * monitor.dispose();
 * ```
 */
export function createStreamMonitor(options: StreamMonitorOptions): {
  signal: AbortSignal;
  reportActivity: () => void;
  getActivity: () => StreamActivity;
  dispose: () => void;
} {
  const controller = new AbortController();
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let eventCount = 0;

  let inactivityTimer: NodeJS.Timeout | null = null;
  let totalTimer: NodeJS.Timeout | null = null;
  let stopped = false;
  const dispose = (): void => {
    stopped = true;
    if (inactivityTimer !== null) clearTimeout(inactivityTimer);
    if (totalTimer !== null) clearTimeout(totalTimer);
    inactivityTimer = null;
    totalTimer = null;
    options.signal?.removeEventListener('abort', onExternalAbort);
  };
  const onExternalAbort = (): void => {
    dispose();
    controller.abort(options.signal?.reason);
  };

  const scheduleInactivityTimeout = (): void => {
    if (stopped) return;
    if (inactivityTimer !== null) {
      clearTimeout(inactivityTimer);
    }
    inactivityTimer = setTimeout(() => {
      if (stopped) return;
      dispose();
      controller.abort(
        new Error(`Stream inactivity timeout: no events for ${options.inactivityTimeoutMs}ms`),
      );
      options.onInactivityTimeout?.();
    }, options.inactivityTimeoutMs);
  };

  // Start inactivity timer
  scheduleInactivityTimeout();

  // Start total timer if configured
  if (options.totalTimeoutMs !== undefined && options.totalTimeoutMs > 0) {
    totalTimer = setTimeout(() => {
      if (stopped) return;
      dispose();
      controller.abort(new Error(`Stream total timeout: exceeded ${options.totalTimeoutMs}ms`));
      options.onTotalTimeout?.();
    }, options.totalTimeoutMs);
  }

  // External abort
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const reportActivity = (): void => {
    if (stopped) return;
    lastActivityAt = Date.now();
    eventCount++;
    scheduleInactivityTimeout();
  };

  const getActivity = (): StreamActivity => ({
    lastActivityAt,
    totalElapsedMs: Date.now() - startedAt,
    eventCount,
  });

  return {
    signal: controller.signal,
    reportActivity,
    getActivity,
    dispose,
  };
}

/** Some consumers stop at the terminal event without asking the iterator for `done`. */
export function monitorStream<T, R>(
  stream: AsyncIterable<T> & { result(): Promise<R> },
  monitor: ReturnType<typeof createStreamMonitor>,
) {
  const iterator = stream[Symbol.asyncIterator]();
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return {
        next: async () => {
          try {
            const result = await iterator.next();
            const type =
              result.value && typeof result.value === 'object'
                ? (result.value as { type?: string }).type
                : undefined;
            if (result.done || type === 'done' || type === 'error') monitor.dispose();
            else monitor.reportActivity();
            return result;
          } catch (error) {
            monitor.dispose();
            throw error;
          }
        },
        return: async () => {
          monitor.dispose();
          return iterator.return ? iterator.return() : { done: true, value: undefined };
        },
      };
    },
    result: async () => {
      try {
        return await stream.result();
      } finally {
        monitor.dispose();
      }
    },
  };
}
