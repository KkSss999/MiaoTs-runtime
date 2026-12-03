// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { ExecutionJson } from '../contracts/execution/index';

/**
 * Server-sent-event framing for transports that receive bytes.
 *
 * The Host owns the socket; this decoder exists for the fetch-backed transport
 * model-system ships for environments that inject a `fetch` instead of a Host
 * port. It splits complete events only: an event that has not finished arrives
 * on the next push.
 */
export interface SseDecoder {
  push(text: string): ExecutionJson[];
  flush(): ExecutionJson[];
}

export function createSseDecoder(
  options: { onInvalidFrame?: (error: unknown, data: string) => void } = {},
): SseDecoder {
  let buffer = '';
  let finished = false;
  const parse = (event: string): ExecutionJson[] => {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
      .trim();
    if (!data || data === '[DONE]') return [];
    try {
      return [JSON.parse(data) as ExecutionJson];
    } catch (error) {
      options.onInvalidFrame?.(error, data);
      return [];
    }
  };
  return {
    push(text) {
      if (finished) throw new Error('SSE_DECODER_FINISHED');
      buffer += text;
      const frames: ExecutionJson[] = [];
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary >= 0) {
        const match = /\r?\n\r?\n/.exec(buffer.slice(boundary))!;
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + match[0].length);
        frames.push(...parse(event));
        boundary = buffer.search(/\r?\n\r?\n/);
      }
      return frames;
    },
    flush() {
      finished = true;
      const remaining = buffer;
      buffer = '';
      return remaining.trim() ? parse(remaining) : [];
    },
  };
}
