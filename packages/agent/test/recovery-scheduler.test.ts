import { describe, expect, it, vi } from './vitest-compat';
import { RecoveryScheduler } from '../src/runtime/recovery-scheduler';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function scheduler(
  overrides: {
    pass?: () => Promise<void>;
    disposed?: boolean;
    ready?: boolean;
  } = {},
) {
  const state = { disposed: overrides.disposed ?? false, ready: overrides.ready ?? true };
  const pass = vi.fn(overrides.pass ?? (async () => {}));
  // A due timer goes through `due`, which in the runtime is the public join method.
  const due = () => {
    void instance.recover().catch(() => undefined);
  };
  const instance = new RecoveryScheduler({
    pass,
    disposed: () => state.disposed,
    ready: () => state.ready,
    due,
  });
  return { instance, pass, state };
}

describe('recovery scheduling', () => {
  it('collapses a batch of requests into one pass on the next tick', async () => {
    const { instance, pass } = scheduler();
    instance.request();
    instance.request();
    instance.request();
    expect(pass).not.toHaveBeenCalled();
    await tick();
    await tick();
    expect(pass).toHaveBeenCalledOnce();
  });

  it('shares the pass that is already running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { instance, pass } = scheduler({ pass: () => gate });
    const first = instance.recover();
    expect(instance.recover()).toBe(first);
    release();
    await first;
    expect(pass).toHaveBeenCalledOnce();
  });

  it('runs exactly one more pass when a request arrives during a pass', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { instance, pass } = scheduler({
      pass: vi
        .fn()
        .mockImplementationOnce(() => gate)
        .mockImplementation(async () => {}),
    });
    const first = instance.recover();
    instance.request();
    release();
    await first;
    await tick();
    await tick();
    expect(pass).toHaveBeenCalledTimes(2);
  });

  it('does not start a pass before the settings it needs are applied', async () => {
    const { instance, pass, state } = scheduler({ ready: false });
    await instance.recover();
    instance.request();
    await tick();
    await tick();
    expect(pass).not.toHaveBeenCalled();
    state.ready = true;
    await instance.recover();
    expect(pass).toHaveBeenCalledOnce();
  });

  it('drops an armed timer instead of running it after shutdown', async () => {
    const { instance, pass, state } = scheduler();
    instance.request();
    state.disposed = true;
    instance.cancel();
    state.disposed = false;
    await tick();
    await tick();
    expect(pass).not.toHaveBeenCalled();
  });

  it('drains an active pass after shutdown without scheduling another pass', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { instance, pass, state } = scheduler({ pass: () => gate });
    const running = instance.recover();
    await Promise.resolve();
    instance.request();
    state.disposed = true;
    instance.cancel();
    let drained = false;
    const closing = instance.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    release();
    await Promise.all([running, closing]);
    await tick();
    expect(drained).toBe(true);
    expect(pass).toHaveBeenCalledOnce();
  });

  it('refuses to start or schedule a pass while the runtime is disposed', async () => {
    const { instance, pass, state } = scheduler();
    state.disposed = true;
    await instance.recover();
    instance.request();
    await tick();
    await tick();
    expect(pass).not.toHaveBeenCalled();
  });
});
