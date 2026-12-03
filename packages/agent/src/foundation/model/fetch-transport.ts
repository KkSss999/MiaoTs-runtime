// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { ExecutionJson } from '../contracts/execution/index';

import { systemClock, type Clock } from '../host/clock';

import { ModelTransportError } from './errors';

import { createSseDecoder } from './sse';

import type { ModelTransportPort, ModelTransportRequest } from './transport';

export interface FetchEndpoint {
  url: string;
  headers?: Record<string, string>;
}

export interface FetchModelTransportOptions {
  /** Injected by the caller. Model-system never reads `globalThis.fetch` on its own. */
  fetch: typeof fetch;
  /** Resolves the URL and authentication for one call. Credentials stay outside the package. */
  endpoint(request: ModelTransportRequest): FetchEndpoint | Promise<FetchEndpoint>;
  clock?: Clock;
  onInvalidFrame?: (error: unknown, data: string) => void;
}

/** `retry-after` is seconds or an HTTP date; `retry-after-ms` is milliseconds. */
export function parseRetryAfterMs(headers: Headers, now: number): number | undefined {
  const millis = headers.get('retry-after-ms');
  if (millis) {
    const value = Number(millis);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  const after = headers.get('retry-after');
  if (!after) return undefined;
  const seconds = Number(after);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(after);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * Fetch-backed transport.
 *
 * The fetch implementation and the endpoint/credential resolver are both
 * injected, so a Host can replace them with an authenticated IPC channel
 * without model-system changing. Protocol framing lives here; protocol
 * *translation* lives in the adapters.
 */
export function createFetchModelTransport(options: FetchModelTransportOptions): ModelTransportPort {
  const clock = options.clock ?? systemClock;
  return {
    async request(request, signal, onFrame) {
      signal.throwIfAborted();
      const endpoint = await options.endpoint(request);
      let response: Response;
      try {
        response = await options.fetch(endpoint.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            ...(endpoint.headers ?? {}),
          },
          body: JSON.stringify(request.payload),
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new ModelTransportError(
          error instanceof Error ? error.message : 'model transport failed',
          { retryable: true, cause: error },
        );
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new ModelTransportError(
          'provider answered ' + response.status + (detail ? ': ' + detail.slice(0, 800) : ''),
          {
            status: response.status,
            retryAfterMs: parseRetryAfterMs(response.headers, clock.now()),
          },
        );
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const frame = JSON.parse(await response.text()) as ExecutionJson;
        await onFrame(frame);
        return frame;
      }
      if (!response.body) throw new ModelTransportError('provider returned no body');
      const reader = response.body.getReader();
      const text = new TextDecoder();
      const decoder = createSseDecoder({ onInvalidFrame: options.onInvalidFrame });
      let terminal: ExecutionJson = null;
      let sawFrame = false;
      for (;;) {
        let next;
        try {
          next = await reader.read();
        } catch (error) {
          if (signal.aborted) throw error;
          throw new ModelTransportError(
            error instanceof Error ? error.message : 'model stream failed',
            { retryable: true, cause: error },
          );
        }
        const frames = next.done
          ? decoder.flush()
          : decoder.push(text.decode(next.value, { stream: true }));
        for (const frame of frames) {
          terminal = frame;
          sawFrame = true;
          await onFrame(frame);
        }
        if (next.done) break;
      }
      if (!sawFrame) throw new ModelTransportError('provider stream produced no frames');
      return terminal;
    },
  };
}
