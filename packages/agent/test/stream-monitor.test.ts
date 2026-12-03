import { describe, expect, it, vi, beforeEach, afterEach } from './vitest-compat';
import { createStreamMonitor, monitorStream } from '../src/runtime/stream-monitor';

describe('StreamMonitor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('creates a monitor with an AbortSignal', () => {
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
    });

    expect(monitor.signal).toBeDefined();
    expect(monitor.signal.aborted).toBe(false);
    monitor.dispose();
  });

  it('aborts on inactivity timeout', () => {
    const onTimeout = vi.fn();
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      onInactivityTimeout: onTimeout,
    });

    expect(monitor.signal.aborted).toBe(false);

    vi.advanceTimersByTime(5000);

    expect(monitor.signal.aborted).toBe(true);
    expect(onTimeout).toHaveBeenCalledOnce();
    monitor.dispose();
  });

  it('resets inactivity timeout on activity', () => {
    const onTimeout = vi.fn();
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      onInactivityTimeout: onTimeout,
    });

    vi.advanceTimersByTime(3000);
    monitor.reportActivity();
    vi.advanceTimersByTime(3000);

    expect(monitor.signal.aborted).toBe(false);
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2000);
    expect(monitor.signal.aborted).toBe(true);
    expect(onTimeout).toHaveBeenCalledOnce();
    monitor.dispose();
  });

  it('aborts on total timeout regardless of activity', () => {
    const onTotalTimeout = vi.fn();
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      onTotalTimeout,
    });

    // Keep reporting activity
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(3000);
      monitor.reportActivity();
    }

    // Even with activity, total timeout fires
    vi.advanceTimersByTime(1000);
    expect(monitor.signal.aborted).toBe(true);
    expect(onTotalTimeout).toHaveBeenCalledOnce();
    monitor.dispose();
  });

  it('aborts immediately if external signal is already aborted', () => {
    const controller = new AbortController();
    controller.abort();

    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      signal: controller.signal,
    });

    expect(monitor.signal.aborted).toBe(true);
    monitor.dispose();
  });

  it('aborts when external signal aborts', () => {
    const controller = new AbortController();
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      signal: controller.signal,
    });

    expect(monitor.signal.aborted).toBe(false);
    controller.abort();
    expect(monitor.signal.aborted).toBe(true);
    monitor.dispose();
  });

  it('tracks activity metrics', () => {
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
    });

    const before = monitor.getActivity();
    expect(before.eventCount).toBe(0);

    vi.advanceTimersByTime(100);
    monitor.reportActivity();
    vi.advanceTimersByTime(100);
    monitor.reportActivity();

    const after = monitor.getActivity();
    expect(after.eventCount).toBe(2);
    expect(after.lastActivityAt).toBeGreaterThanOrEqual(before.lastActivityAt);

    monitor.dispose();
  });

  it('cleans up timers on dispose', () => {
    const onTimeout = vi.fn();
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      onInactivityTimeout: onTimeout,
    });

    monitor.dispose();

    vi.advanceTimersByTime(15000);
    expect(monitor.signal.aborted).toBe(false);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('clears both deadlines on external cancellation and ignores late activity', () => {
    const external = new AbortController();
    const timeout = vi.fn();
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      signal: external.signal,
      onInactivityTimeout: timeout,
      onTotalTimeout: timeout,
    });
    external.abort(new Error('user stopped'));
    monitor.reportActivity();
    vi.advanceTimersByTime(20000);
    expect(monitor.signal.aborted).toBe(true);
    expect(timeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never re-arms a disposed monitor or logs a second timeout after inactivity aborts it', () => {
    const timeout = vi.fn();
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      onInactivityTimeout: timeout,
      onTotalTimeout: timeout,
    });
    vi.advanceTimersByTime(5000);
    monitor.reportActivity();
    vi.advanceTimersByTime(20000);
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const disposed = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      onInactivityTimeout: timeout,
    });
    disposed.dispose();
    disposed.reportActivity();
    vi.advanceTimersByTime(5000);
    expect(timeout).toHaveBeenCalledTimes(1);
  });

  it('cleans up at a terminal event even when no further iterator read or result call is made', async () => {
    for (const type of ['done', 'error']) {
      const timeout = vi.fn();
      const monitor = createStreamMonitor({
        inactivityTimeoutMs: 5000,
        onInactivityTimeout: timeout,
      });
      const wrapped = monitorStream(
        {
          async *[Symbol.asyncIterator]() {
            yield { type };
          },
          result: async () => 'finished',
        },
        monitor,
      );
      expect((await wrapped[Symbol.asyncIterator]().next()).value).toEqual({ type });
      vi.advanceTimersByTime(10000);
      expect(timeout).not.toHaveBeenCalled();
    }
  });

  it('disposes on iterator errors and forwards early iterator closure to the underlying source', async () => {
    const timeout = vi.fn();
    const monitor = createStreamMonitor({
      inactivityTimeoutMs: 5000,
      onInactivityTimeout: timeout,
    });
    const wrapped = monitorStream(
      {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw new Error('broken stream');
          },
        }),
        result: async () => '',
      },
      monitor,
    );
    await expect(wrapped[Symbol.asyncIterator]().next()).rejects.toThrow('broken stream');
    vi.advanceTimersByTime(10000);
    expect(timeout).not.toHaveBeenCalled();
    const close = vi.fn(async () => ({ done: true as const, value: undefined }));
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: { type: 'text_delta' } }),
        return: close,
      }),
      result: async () => '',
    };
    const another = monitorStream(source, createStreamMonitor({ inactivityTimeoutMs: 5000 }));
    await another[Symbol.asyncIterator]().return!();
    expect(close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
