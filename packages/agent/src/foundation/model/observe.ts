// Framework dependency slice; preserves legacy persisted shapes during adoption.
/**
 * Transport observation for model-call evidence.
 *
 * These helpers wrap a `fetch` implementation and report what crossed the wire.
 * They never collect credential headers: only the request body and the response
 * bytes are observed, and an observer that throws cannot disturb business I/O.
 */

/** Observe billing receipts in streaming responses without consuming credential headers. */
export function receiptFetch(
  base: typeof fetch,
  receipt: (id?: string, cost?: number) => void,
): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (!response.body) return response;
    const decoder = new TextDecoder();
    let pending = '';
    const inspect = (line: string) => {
      const body = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
      if (!body.startsWith('{')) return;
      try {
        const value = JSON.parse(body) as {
          id?: unknown;
          usage?: { cost?: unknown; total_cost?: unknown };
        };
        const cost = value.usage?.cost ?? value.usage?.total_cost;
        receipt(
          typeof value.id === 'string' ? value.id : undefined,
          typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
        );
      } catch {
        /* Non-JSON SSE frames do not carry receipts. */
      }
    };
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          pending += decoder.decode(chunk, { stream: true });
          let newline: number;
          while ((newline = pending.indexOf('\n')) >= 0) {
            inspect(pending.slice(0, newline));
            pending = pending.slice(newline + 1);
          }
          if (pending.length > 1_000_000) pending = '';
          controller.enqueue(chunk);
        },
        flush() {
          pending += decoder.decode();
          inspect(pending);
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/** Observe a fetch transport without collecting authentication headers or delaying business I/O. */
export function observeModelFetch(
  base: typeof fetch,
  observer: (event: string, data: unknown) => void,
): typeof fetch {
  let attempt = 0;
  const observe = (event: string, data: unknown) => {
    try {
      observer(event, data);
    } catch {
      /* Isolate diagnostics. */
    }
  };
  return async (input, init) => {
    const attemptId = ++attempt;
    const started = performance.now();
    const body = typeof init?.body === 'string' ? init.body : undefined;
    let endpoint: string | undefined;
    try {
      const url = new URL(input instanceof Request ? input.url : String(input));
      endpoint = url.origin + url.pathname;
    } catch {
      /* Invalid URLs remain the provider's error. */
    }
    observe('http.request', {
      attemptId,
      endpoint,
      method: init?.method ?? (input instanceof Request ? input.method : 'POST'),
      body,
    });
    if (body === undefined && input instanceof Request) {
      try {
        const requestReader = input.clone().body?.getReader();
        if (requestReader)
          void (async () => {
            const decoder = new TextDecoder();
            const parts: string[] = [];
            let bytes = 0;
            try {
              for (;;) {
                const next = await requestReader.read();
                if (next.done) break;
                bytes += next.value.byteLength;
                if (bytes > 32 * 1024 * 1024) {
                  observe('http.request-body-unavailable', {
                    attemptId,
                    reason: 'capture-size-limit',
                    bytes,
                  });
                  void requestReader.cancel().catch(() => undefined);
                  return;
                }
                parts.push(decoder.decode(next.value, { stream: true }));
              }
              parts.push(decoder.decode());
              observe('http.request-body', { attemptId, body: parts.join('') });
            } catch (error) {
              observe('http.request-body-unavailable', { attemptId, error });
            }
          })();
      } catch {
        observe('http.request-body-unavailable', { attemptId });
      }
    }
    try {
      const response = await base(input, init);
      observe('http.response', {
        attemptId,
        status: response.status,
        durationMs: performance.now() - started,
      });
      if (!response.body) {
        observe('http.end', {
          attemptId,
          emptyBody: true,
          durationMs: performance.now() - started,
        });
        return response;
      }
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      let cancelled = false;
      const streamed = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await reader.read();
            if (cancelled) return;
            if (next.done) {
              observe('http.end', {
                attemptId,
                text: decoder.decode(),
                durationMs: performance.now() - started,
              });
              controller.close();
            } else {
              observe('http.chunk', {
                attemptId,
                text: decoder.decode(next.value, { stream: true }),
              });
              controller.enqueue(next.value);
            }
          } catch (error) {
            if (cancelled) return;
            observe('http.error', { attemptId, error });
            controller.error(error);
          }
        },
        async cancel(reason) {
          cancelled = true;
          observe('http.cancel', { attemptId, reason });
          await reader.cancel(reason);
        },
      });
      return new Response(streamed, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      observe('http.error', { attemptId, error });
      throw error;
    }
  };
}
