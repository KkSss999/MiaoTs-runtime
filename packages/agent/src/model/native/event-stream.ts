import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream } from './types';

/** A single-consumer event channel whose terminal result also works without iteration. */
export function createAssistantMessageEventStream(
  onCancel?: (reason: Error) => void,
): AssistantMessageEventStream {
  const queue: AssistantMessageEvent[] = [];
  const wake = new Set<() => void>();
  let closed = false,
    terminal: AssistantMessage | undefined;
  let resolve!: (message: AssistantMessage) => void, reject!: (error: Error) => void;
  const completed = new Promise<AssistantMessage>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // Producers can finish before a caller attaches result(); preserve rejection
  // semantics without exposing a process-level unhandled rejection in that gap.
  void completed.catch(() => undefined);
  const signalReaders = () => {
    for (const notify of [...wake]) notify();
    wake.clear();
  };
  const finish = (message?: AssistantMessage) => {
    if (closed) return;
    closed = true;
    terminal = message;
    if (terminal) resolve(terminal);
    else reject(new Error('MODEL_STREAM_ENDED_WITHOUT_RESULT'));
    signalReaders();
  };
  return {
    push(event) {
      if (closed) return;
      queue.push(event);
      if (event.type === 'done') finish(event.message);
      else if (event.type === 'error') finish(event.error);
      else signalReaders();
    },
    end: finish,
    result: () => completed,
    [Symbol.asyncIterator]() {
      let returned = false;
      let waiting: (() => void) | undefined;
      return {
        async next(): Promise<IteratorResult<AssistantMessageEvent>> {
          while (!returned && !queue.length && !closed)
            await new Promise<void>((resume) => {
              waiting = resume;
              wake.add(resume);
            });
          waiting = undefined;
          if (returned || !queue.length) return { done: true, value: undefined };
          return { done: false, value: queue.shift()! };
        },
        async return(): Promise<IteratorResult<AssistantMessageEvent>> {
          returned = true;
          if (waiting) {
            wake.delete(waiting);
            waiting();
            waiting = undefined;
          }
          if (!closed) {
            const reason = new Error('MODEL_STREAM_CONSUMER_CLOSED');
            try {
              onCancel?.(reason);
            } finally {
              closed = true;
              reject(reason);
              signalReaders();
            }
          }
          return { done: true, value: undefined };
        },
      };
    },
  };
}
