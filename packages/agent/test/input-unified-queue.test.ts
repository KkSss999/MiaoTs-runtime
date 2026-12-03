import { expect, it } from './vitest-compat';
import { SessionInputQueue, type InputHost, type InputJournal } from '../src/runtime/input-queue';

function fixture(initial?: InputJournal) {
  const live = { running: true, writeInFlight: false, runId: 'run' as string | null };
  let idleGate: Promise<void> = Promise.resolve();
  let saved = initial && structuredClone(initial);
  const calls: Array<{ id: string; source: string | undefined; text: string }> = [];
  const accepted = new Set<string>();
  const steering = new Set<string>();
  const host: InputHost = {
    state: () => live,
    load: async () => saved && structuredClone(saved),
    save: async (_sessionId, value) => {
      saved = structuredClone(value);
    },
    prompt: async (_sessionId, text, _images, _delivery, id, source) => {
      calls.push({ id, source, text });
    },
    accepted: (_sessionId, id) => accepted.has(id),
    steer: (_sessionId, _text, _images, id) => {
      if (id) steering.add(id);
    },
    takePendingSteer: (_sessionId, id) => steering.delete(id),
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: () => idleGate,
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  return {
    queue: new SessionInputQueue(host),
    live,
    host,
    steering,
    /** Holds `host.idle` until the returned function is called, as a running turn would. */
    hold: () => {
      let open!: () => void;
      idleGate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return open;
    },
    calls,
    accepted,
    saved: () => structuredClone(saved!),
  };
}

const target = { sessionId: 's', images: [] };
const agent = {
  role: 'store' as const,
  agentId: 'agent',
  sessionId: 'agent-session',
  taskId: 'task',
  label: 'Worker',
};

it('rejects deferral after the loop took a steer even before the journal observes it', async () => {
  const f = fixture();
  const sent = await f.queue.send({ ...target, requestId: 'taken', mode: 'steer', text: 'taken' });
  expect(f.steering.delete(sent.inputId)).toBe(true);
  const before = f.saved();
  await expect(f.queue.defer('s', sent.inputId, before.revision!)).rejects.toMatchObject({
    code: 'AGENT_INPUT_NOT_AVAILABLE',
  });
  expect(f.saved()).toEqual(before);
  await f.queue.observed('s', 'taken', [], 'run', sent.inputId);
  f.live.running = false;
  await f.queue.end('s', 'normal', 'run');
  expect(f.calls).toEqual([]);
});

it('keeps the original message for turn settlement when saving the deferral fails', async () => {
  const f = fixture();
  const waiting = await f.queue.send({
    ...target,
    requestId: 'waiting',
    mode: 'queue',
    text: 'waiting',
  });
  const sent = await f.queue.send({
    ...target,
    requestId: 'original',
    mode: 'steer',
    text: 'original',
  });
  const originalSave = f.host.save;
  f.host.save = async () => {
    throw new Error('disk unavailable');
  };
  await expect(f.queue.defer('s', sent.inputId, f.saved().revision!)).rejects.toThrow(
    'disk unavailable',
  );
  expect(f.steering.has(sent.inputId)).toBe(false);
  expect(f.calls).toEqual([]);
  f.host.save = originalSave;
  f.live.running = false;
  await f.queue.end('s', 'normal', 'run');
  await f.queue.end('s', 'normal', 'run');
  expect(f.calls.map(({ id }) => id)).toEqual([waiting.inputId, sent.inputId]);
});

it('keeps owner, Host and Agent inputs in one durable order and inserts steering ahead of waiting items', async () => {
  const f = fixture();
  const owner = await f.queue.send({ ...target, requestId: 'owner', mode: 'queue', text: 'owner' });
  const host = await f.queue.send(
    { ...target, requestId: 'host', mode: 'queue', text: 'host' },
    'host',
    { kind: 'host', hostId: 'host', label: 'Host' },
  );
  const worker = await f.queue.send(
    { ...target, requestId: 'agent', mode: 'queue', text: 'agent' },
    'agent',
    agent,
  );
  const first = await f.queue.send({
    ...target,
    requestId: 'priority-1',
    mode: 'steer',
    text: 'first',
  });
  const second = await f.queue.send(
    { ...target, requestId: 'priority-2', mode: 'steer', text: 'second' },
    'host',
    { kind: 'host', hostId: 'host', label: 'Host' },
  );
  const journal = f.saved();
  expect(journal.state.pending.map(({ message }) => message.id)).toEqual([
    first.inputId,
    second.inputId,
    owner.inputId,
    host.inputId,
    worker.inputId,
  ]);
  expect(journal.state.pending.map(({ kind }) => kind)).toEqual([
    'steer',
    'steer',
    'queue',
    'queue',
    'queue',
  ]);
  const view = await f.queue.state('s');
  expect(view.queue.map((message) => message.id)).toEqual([
    owner.inputId,
    host.inputId,
    worker.inputId,
  ]);
  expect(view.pendingSteers.map((message) => message.id)).toEqual([first.inputId, second.inputId]);
  expect(worker.applied).toBe('queue');
  await expect(
    f.queue.send({ ...target, requestId: 'agent', mode: 'steer', text: 'agent' }, 'agent', agent),
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect('queue' in journal.state).toBe(false);
  expect('pendingSteers' in journal.state).toBe(false);
  f.live.running = false;
  f.live.runId = null;
  for (let i = 0; i < 5; i++) await f.queue.end('s', 'normal', 'run');
  expect(f.calls.map(({ id }) => id)).toEqual([
    first.inputId,
    second.inputId,
    owner.inputId,
    host.inputId,
    worker.inputId,
  ]);
});

it('advances only the matching Session and leaves another Session queue intact', async () => {
  const live = new Map([
    ['a', { running: true, writeInFlight: false, runId: 'run-a' as string | null }],
    ['b', { running: true, writeInFlight: false, runId: 'run-b' as string | null }],
  ]);
  const saved = new Map<string, InputJournal>();
  const delivered: string[] = [];
  const host: InputHost = {
    state: (id) => live.get(id)!,
    load: async (id) => saved.get(id) && structuredClone(saved.get(id)!),
    save: async (id, value) => {
      saved.set(id, structuredClone(value));
    },
    prompt: async (id) => {
      delivered.push(id);
    },
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  const queue = new SessionInputQueue(host);
  await queue.send({ sessionId: 'a', requestId: 'a', mode: 'queue', text: 'a' });
  const b = await queue.send({ sessionId: 'b', requestId: 'b', mode: 'queue', text: 'b' });
  live.get('a')!.running = false;
  live.get('a')!.runId = null;
  await queue.end('a', 'failed', 'run-a');
  expect(delivered).toEqual(['a']);
  expect((await queue.snapshot('b')).state.pending.map(({ message }) => message.id)).toEqual([
    b.inputId,
  ]);
});

it.each(['normal', 'failed'] as const)(
  'automatically advances a waiting message after a %s turn ends',
  async (reason) => {
    const f = fixture();
    const message = await f.queue.send({
      ...target,
      requestId: 'next',
      mode: 'queue',
      text: 'next',
    });
    f.live.running = false;
    f.live.runId = null;
    await f.queue.end('s', reason, 'run');
    expect(f.calls).toEqual([{ id: message.inputId, source: 'owner', text: 'next' }]);
    expect((await f.queue.snapshot('s')).state.pending).toEqual([]);
  },
);

it('retains a waiting input after an uncoordinated stop until it is explicitly resumed', async () => {
  const f = fixture();
  const next = await f.queue.send({ ...target, requestId: 'next', mode: 'queue', text: 'next' });
  f.live.running = false;
  f.live.runId = null;
  await f.queue.end('s', 'stopped', 'run');
  expect(f.calls).toEqual([]);
  expect((await f.queue.snapshot('s')).state).toMatchObject({
    paused: 'run_stopped',
    pending: [{ message: { id: next.inputId } }],
  });
  const reopened = fixture(f.saved());
  reopened.live.running = false;
  reopened.live.runId = null;
  expect((await reopened.queue.snapshot('s')).state.paused).toBe('run_stopped');
  await reopened.queue.pause('s', null);
  expect(reopened.calls.map(({ id }) => id)).toEqual([next.inputId]);
});

it('proves a stale pause revision had no effect before allowing a retry', async () => {
  const f = fixture();
  const snapshot = await f.queue.snapshot('s');
  await f.queue.send({ ...target, requestId: 'next', mode: 'queue', text: 'next' });
  await expect(f.queue.pause('s', 'owner', snapshot.revision, 'gate')).rejects.toMatchObject({
    code: 'AGENT_INPUT_REVISION_CONFLICT',
    effect: 'not_applied',
  });
  const current = await f.queue.snapshot('s');
  expect(current.state.paused).toBeNull();
  expect(current.migrationHolds ?? {}).toEqual({});
});

it('checks Host authority before advancing after a failed turn', async () => {
  let allowed = true;
  const live = { running: true, writeInFlight: false, runId: 'run' as string | null };
  const calls: string[] = [];
  const queue = new SessionInputQueue({
    canAutoDispatch: () => allowed,
    state: () => live,
    load: async () => undefined,
    save: async () => {},
    prompt: async (_sessionId, _text, _images, _delivery, id) => {
      calls.push(id);
    },
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  });
  const next = await queue.send({ ...target, requestId: 'guarded', mode: 'queue', text: 'next' });
  allowed = false;
  live.running = false;
  live.runId = null;
  await queue.end('s', 'failed', 'run');
  expect(calls).toEqual([]);
  expect((await queue.snapshot('s')).state.pending[0]?.message.id).toBe(next.inputId);
  await queue.pause('s', 'owner', undefined, 'host-gate');
  allowed = true;
  await queue.pause('s', null, undefined, 'host-gate');
  expect(calls).toEqual([next.inputId]);
});

it('retains queued input if Host authority changes while dispatch is being journaled', async () => {
  let allowed = true;
  const live = { running: true, writeInFlight: false, runId: 'run' as string | null };
  let saved: InputJournal | undefined;
  const calls: string[] = [];
  const queue = new SessionInputQueue({
    canAutoDispatch: () => allowed,
    state: () => live,
    load: async () => saved,
    save: async (_id, journal) => {
      saved = structuredClone(journal);
      if (journal.dispatch) allowed = false;
    },
    prompt: async (_sessionId, _text, _images, _delivery, id) => {
      calls.push(id);
    },
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  });
  const next = await queue.send({ ...target, requestId: 'guarded', mode: 'queue', text: 'next' });
  live.running = false;
  live.runId = null;
  await queue.end('s', 'failed', 'run');
  expect(calls).toEqual([]);
  expect(saved?.dispatch).toBeUndefined();
  expect(saved?.state.pending[0]?.message.id).toBe(next.inputId);
});

it.each(['normal', 'failed', 'stopped'] as const)(
  'preserves an owner pause across a %s end and lifecycle release',
  async (reason) => {
    const f = fixture();
    const next = await f.queue.send({ ...target, requestId: 'next', mode: 'queue', text: 'next' });
    await f.queue.pause('s', 'owner');
    f.queue.holdAuto('s', 'lifecycle');
    await f.queue.pause('s', 'run_stopped');
    f.live.running = false;
    f.live.runId = null;
    await f.queue.end('s', reason, 'run');
    await f.queue.releaseAuto('s', 'lifecycle');
    expect((await f.queue.snapshot('s')).state.paused).toBe('owner');
    expect(f.calls).toEqual([]);
    await f.queue.send({ ...target, requestId: 'later', mode: 'queue', text: 'later' });
    expect((await f.queue.snapshot('s')).state.paused).toBe('owner');
    expect(f.calls).toEqual([]);
    const reopened = fixture(f.saved());
    reopened.live.running = false;
    reopened.live.runId = null;
    expect((await reopened.queue.snapshot('s')).state.paused).toBe('owner');
    await reopened.queue.pause('s', null);
    expect(reopened.calls[0]?.id).toBe(next.inputId);
  },
);

it('waits for the old run to settle before opening the next turn', async () => {
  let release!: () => void;
  const settled = new Promise<void>((resolve) => {
    release = resolve;
  });
  let saved: InputJournal | undefined;
  const live = { running: true, writeInFlight: false, runId: 'run' as string | null };
  const calls: string[] = [];
  const host: InputHost = {
    state: () => live,
    load: async () => saved,
    save: async (_sessionId, value) => {
      saved = structuredClone(value);
    },
    prompt: async (_sessionId, text) => {
      calls.push(text);
    },
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {
      await settled;
    },
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  const queue = new SessionInputQueue(host);
  await queue.send({ ...target, requestId: 'next', mode: 'queue', text: 'next' });
  live.running = false;
  live.runId = null;
  const stopping = queue.end('s', 'stopped', 'run');
  await Promise.resolve();
  expect(calls).toEqual([]);
  release();
  await stopping;
  expect(calls).toEqual([]);
  await queue.pause('s', null);
  expect(calls).toEqual(['next']);
});

it('waits for Host lifecycle holds to release before automatically opening another turn', async () => {
  const f = fixture();
  f.queue.holdAuto('s', 'stop-task');
  f.queue.holdAuto('s', 'stop-task');
  f.queue.holdAuto('s', 'shared-resource');
  const message = await f.queue.send({ ...target, requestId: 'next', mode: 'steer', text: 'next' });
  expect(message.applied).toBe('queue');
  f.live.running = false;
  f.live.runId = null;
  await f.queue.end('s', 'stopped', 'run');
  expect(f.calls).toEqual([]);
  await f.queue.releaseAuto('s', 'stop-task');
  expect(f.calls).toEqual([]);
  await f.queue.releaseAuto('s', 'shared-resource');
  expect(f.calls.map(({ id }) => id)).toEqual([message.inputId]);
});

it('durably accepts inputs during compaction and waits to dispatch or maintain the Session', async () => {
  const f = fixture();
  f.live.running = false;
  f.live.runId = null;
  let start!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    start = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const compacting = f.queue.withIdleCompaction('s', async () => {
    start();
    await gate;
  });
  await entered;
  await expect(f.queue.withIdleCompaction('s', async () => {})).rejects.toMatchObject({
    code: 'AGENT_BUSY',
    effect: 'not_applied',
  });
  const queued = await f.queue.send({
    ...target,
    requestId: 'during-compact',
    mode: 'queue',
    text: 'waiting',
  });
  expect(queued.applied).toBe('queue');
  expect(f.saved().state.pending.map(({ message }) => message.id)).toEqual([queued.inputId]);
  expect(f.calls).toEqual([]);
  let maintained = false;
  const maintenance = f.queue.withIdleExclusive('s', async () => {
    maintained = true;
  });
  await Promise.resolve();
  expect(maintained).toBe(false);
  release();
  await compacting;
  await maintenance;
  expect(maintained).toBe(true);
  expect(f.calls.map(({ id }) => id)).toEqual([queued.inputId]);
});

it('allows manual compaction with pending messages when the Session is idle', async () => {
  const f = fixture();
  const queued = await f.queue.send({
    ...target,
    requestId: 'already-waiting',
    mode: 'queue',
    text: 'waiting',
  });
  f.live.running = false;
  f.live.runId = null;
  let observed: string[] = [];
  await f.queue.withIdleCompaction('s', async () => {
    observed = f.saved().state.pending.map(({ message }) => message.id);
    expect(f.calls).toEqual([]);
  });
  expect(observed).toEqual([queued.inputId]);
  expect(f.calls.map(({ id }) => id)).toEqual([queued.inputId]);
});

it('makes compaction wait for the running turn and fences queued input until it is done', async () => {
  const f = fixture();
  const endTurn = f.hold();
  let ran = false;
  const compacting = f.queue.withIdleCompaction('s', async () => {
    ran = true;
    expect(f.calls).toEqual([]);
  });
  await Promise.resolve();
  const queued = await f.queue.send({
    ...target,
    requestId: 'behind',
    mode: 'queue',
    text: 'next',
  });
  expect(ran).toBe(false);
  // The turn ends: the queue must not start `next` before the compaction has run.
  f.live.running = false;
  f.live.runId = null;
  endTurn();
  await Promise.all([f.queue.end('s', 'normal', 'run'), compacting]);
  expect(ran).toBe(true);
  expect(f.calls.map(({ id }) => id)).toEqual([queued.inputId]);
});

it('lets a live steer reach the running turn while compaction waits for it', async () => {
  const f = fixture();
  const steers: string[] = [];
  const endTurn = f.hold();
  const compacting = f.queue.withIdleCompaction('s', async () => {});
  await Promise.resolve();
  const receipt = await f.queue.send({
    ...target,
    requestId: 'answer',
    mode: 'steer',
    text: 'yes',
  });
  steers.push(receipt.applied);
  expect(steers).toEqual(['steer']);
  f.live.running = false;
  endTurn();
  await compacting;
});

it('restarts the queue when a waiting compaction fails', async () => {
  const f = fixture();
  const endTurn = f.hold();
  const compacting = f.queue.withIdleCompaction('s', async () => {});
  await Promise.resolve();
  const queued = await f.queue.send({ ...target, requestId: 'q', mode: 'queue', text: 'next' });
  // The turn is still marked running when it ends: the compaction refuses without applying.
  endTurn();
  await expect(compacting).rejects.toMatchObject({ code: 'AGENT_BUSY', effect: 'not_applied' });
  f.live.running = false;
  f.live.runId = null;
  await f.queue.end('s', 'normal', 'run');
  expect(f.calls.map(({ id }) => id)).toEqual([queued.inputId]);
});

it('keeps N in-flight queued inputs intact and in order when compaction arrives suddenly', async () => {
  const f = fixture();
  const endTurn = f.hold();
  const sent: string[] = [];
  const modes = ['queue', 'queue', 'steer', 'queue', 'queue', 'steer', 'queue', 'queue'] as const;
  // A mix of queued and steering inputs is already on the way when the compaction request lands.
  for (const [index, mode] of modes.entries())
    sent.push(
      (await f.queue.send({ ...target, requestId: `n-${index}`, mode, text: `m${index}` })).inputId,
    );
  let during: string[] = [];
  const compacting = f.queue.withIdleCompaction('s', async () => {
    during = f.saved().state.pending.map(({ message }) => message.id);
    expect(f.calls).toEqual([]);
  });
  await Promise.resolve();
  // More input keeps arriving while compaction waits and while it runs.
  const late = (await f.queue.send({ ...target, requestId: 'late', mode: 'queue', text: 'late' }))
    .inputId;
  let settled = false;
  void compacting.then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The turn in flight has not ended, so nothing dispatched and the compaction has not run.
  expect(settled).toBe(false);
  expect(f.calls).toEqual([]);
  f.live.running = false;
  f.live.runId = null;
  endTurn();
  await Promise.all([f.queue.end('s', 'normal', 'run'), compacting]);
  // Every input, including the late one, survived compaction; none was dropped or duplicated.
  const everything = [
    ...f.calls.map(({ id }) => id),
    ...f.saved().state.pending.map(({ message }) => message.id),
  ];
  expect(new Set(everything).size).toBe(everything.length);
  expect([...everything].sort()).toEqual([...sent, late].sort());
  expect([...during].sort()).toEqual([...sent, late].sort());
  // Dispatch resumed only after the compaction, in exactly the order the queue held at that point.
  expect(everything).toEqual(during);
  expect(f.calls[0]?.id).toBe(during[0]);
});

it('retains an owner question and its queued input when compaction fails', async () => {
  const f = fixture();
  f.live.running = false;
  f.live.runId = null;
  await f.queue.pause('s', 'waiting_for_user');
  let start!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    start = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const compacting = f.queue.withIdleCompaction('s', async () => {
    start();
    await gate;
    throw new Error('summary unavailable');
  });
  await entered;
  const queued = await f.queue.send({
    ...target,
    requestId: 'waiting-answer',
    mode: 'queue',
    text: 'waiting',
  });
  release();
  await expect(compacting).rejects.toThrow('summary unavailable');
  const journal = f.saved();
  expect(journal.state.paused).toBe('waiting_for_user');
  expect(journal.state.pending.map(({ message }) => message.id)).toEqual([queued.inputId]);
  expect(f.calls).toEqual([]);
});

it('queues an interrupt during a Host hold without aborting a write in progress', async () => {
  const f = fixture();
  f.live.writeInFlight = true;
  f.queue.holdAuto('s', 'stop-task');
  const message = await f.queue.send({
    ...target,
    requestId: 'interrupt-held',
    mode: 'interrupt',
    text: 'after stop',
  });
  expect(message.applied).toBe('queue');
  expect(f.calls).toEqual([]);
  expect(f.saved().state.pending.map(({ message: pending }) => pending.id)).toEqual([
    message.inputId,
  ]);
  f.live.running = false;
  f.live.runId = null;
  await f.queue.end('s', 'stopped', 'run');
  expect(f.calls).toEqual([]);
  await f.queue.releaseAuto('s', 'stop-task');
  expect(f.calls.map(({ id }) => id)).toEqual([message.inputId]);
});

it('does not replay a steer that was durably accepted while an interrupt settled', async () => {
  let saved: InputJournal | undefined;
  let steerId = '';
  const accepted = new Set<string>();
  const live = { running: true, writeInFlight: false, runId: 'run' as string | null };
  const calls: string[] = [];
  const host: InputHost = {
    state: () => live,
    taskForInput: (_sessionId, runId) => (runId === 'run' ? 'old-task' : null),
    load: async () => saved && structuredClone(saved),
    save: async (_sessionId, value) => {
      saved = structuredClone(value);
    },
    prompt: async (_sessionId, _text, _images, _delivery, id) => {
      calls.push(id);
    },
    acceptedDurable: async (_sessionId, id) => accepted.has(id),
    steer: (_sessionId, _text, _images, id) => {
      steerId = id!;
    },
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {
      accepted.add(steerId);
      live.running = false;
      live.runId = null;
    },
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  const queue = new SessionInputQueue(host);
  const steer = await queue.send({ ...target, requestId: 'steer', mode: 'steer', text: 'steer' });
  const interrupt = await queue.send({
    ...target,
    requestId: 'interrupt',
    mode: 'interrupt',
    text: 'interrupt',
  });
  const snapshot = await queue.snapshot('s');
  expect(calls).toEqual([interrupt.inputId]);
  expect(snapshot.delivered).toContain(steer.inputId);
  expect(snapshot.taskAssociations?.[steer.inputId]).toEqual({ taskId: 'old-task' });
  expect(snapshot.state.pending).toEqual([]);
});

it.each(['owner', 'host', 'agent'] as const)(
  'wakes a recovered Session when a new %s input arrives',
  async (source) => {
    const original = fixture();
    const old = await original.queue.send({
      ...target,
      requestId: 'old',
      mode: 'queue',
      text: 'old',
    });
    const f = fixture(original.saved());
    f.live.running = false;
    f.live.runId = null;
    const sender =
      source === 'agent'
        ? agent
        : source === 'host'
          ? { kind: 'host' as const, hostId: 'host', label: 'Host' }
          : undefined;
    const newInput = await f.queue.send(
      { ...target, requestId: 'new', mode: 'queue', text: 'new' },
      source,
      sender,
    );
    expect(f.calls.map(({ id }) => id)).toEqual([old.inputId]);
    expect((await f.queue.snapshot('s')).state.pending.map(({ message }) => message.id)).toEqual([
      newInput.inputId,
    ]);
  },
);

it('accepts more than the old queue limit across queued and steering messages', async () => {
  const f = fixture();
  for (let i = 0; i < 120; i++)
    await f.queue.send({
      ...target,
      requestId: `id-${i}`,
      mode: i % 2 ? 'steer' : 'queue',
      text: `message ${i}`,
    });
  expect((await f.queue.snapshot('s')).state.pending).toHaveLength(120);
});

it('keeps 100 concurrently active Session queues isolated', async () => {
  const saved = new Map<string, InputJournal>();
  const host: InputHost = {
    state: () => ({ running: true, writeInFlight: false, runId: 'run' }),
    load: async (id) => saved.get(id),
    save: async (id, journal) => {
      saved.set(id, structuredClone(journal));
    },
    prompt: async () => {},
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  const queue = new SessionInputQueue(host);
  for (let index = 0; index < 100; index++) {
    const sessionId = `session-${index}`;
    for (let item = 0; item < 25; item++)
      await queue.send({
        sessionId,
        requestId: `${sessionId}-${item}`,
        mode: 'queue',
        text: `${item}`,
      });
  }
  expect(saved.size).toBe(100);
  for (let index = 0; index < 100; index++) {
    const sessionId = `session-${index}`;
    const pending = (await queue.snapshot(sessionId)).state.pending;
    expect(pending.map(({ message }) => message.text)).toEqual(
      Array.from({ length: 25 }, (_, item) => `${item}`),
    );
    expect(pending.every(({ message }) => message.sessionId === sessionId)).toBe(true);
  }
});

it.each(['owner', 'host', 'agent'] as const)(
  'does not discard a pending %s input during session maintenance',
  async (source) => {
    const f = fixture();
    const sender =
      source === 'agent'
        ? agent
        : source === 'host'
          ? { kind: 'host' as const, hostId: 'host', label: 'Host' }
          : undefined;
    const input = await f.queue.send(
      { ...target, requestId: 'pending', mode: 'queue', text: 'pending' },
      source,
      sender,
    );
    f.live.running = false;
    f.live.runId = null;
    await expect(f.queue.withIdleSession('s', async () => {})).rejects.toMatchObject({
      code: 'AGENT_INPUT_PENDING',
    });
    await expect(f.queue.resetHostDeliveries('s')).rejects.toMatchObject({
      code: 'AGENT_INPUT_PENDING',
    });
    expect((await f.queue.snapshot('s')).state.pending.map(({ message }) => message.id)).toEqual([
      input.inputId,
    ]);
  },
);

it('fails closed when a saved queue has duplicate input identities', async () => {
  const input = {
    id: 'same',
    sessionId: 's',
    text: 'text',
    images: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const invalid = {
    state: {
      sessionId: 's',
      pending: [
        { kind: 'queue', message: input },
        { kind: 'queue', message: input },
      ],
      paused: null,
      writeInFlight: false,
    },
    receipts: {},
    delivered: [],
  } as InputJournal;
  const f = fixture(invalid);
  await expect(f.queue.snapshot('s')).rejects.toMatchObject({
    code: 'AGENT_INPUT_JOURNAL_INVALID',
  });
  expect(f.calls).toEqual([]);
});

it('isolates an uncertain dispatch without replaying it and permits independent later input', async () => {
  const f = fixture();
  const message = await f.queue.send({ ...target, requestId: 'next', mode: 'queue', text: 'next' });
  const journal = f.saved();
  journal.dispatch = { inputId: message.inputId, delivery: 'queue' };
  const later = await f.queue.send({ ...target, requestId: 'later', mode: 'queue', text: 'later' });
  journal.state.pending.push(
    f.saved().state.pending.find((entry) => entry.message.id === later.inputId)!,
  );
  f.live.running = false;
  f.live.runId = null;
  const reopened = fixture(journal);
  reopened.live.running = false;
  reopened.live.runId = null;
  const snapshot = await reopened.queue.snapshot('s');
  await reopened.queue.pause('s', null, snapshot.revision);
  expect(reopened.calls.map(({ id }) => id)).toEqual([later.inputId]);
  const after = await reopened.queue.snapshot('s');
  expect(after.dispatch).toBeUndefined();
  expect(after.quarantinedInputs?.[message.inputId]?.text).toBe('next');
  expect(after.quarantineReasons?.[message.inputId]).toBe('dispatch_unconfirmed');
});

it('isolates a frozen batch while preserving its exact membership and later work', async () => {
  const f = fixture();
  const first = await f.queue.send({ ...target, requestId: 'first', mode: 'queue', text: 'first' });
  const second = await f.queue.send({
    ...target,
    requestId: 'second',
    mode: 'queue',
    text: 'second',
  });
  const later = await f.queue.send({ ...target, requestId: 'later', mode: 'queue', text: 'later' });
  const journal = f.saved();
  const batch = [first.inputId, second.inputId];
  journal.dispatch = { inputId: first.inputId, inputIds: batch, delivery: 'queue' };
  const reopened = fixture(journal);
  reopened.live.running = false;
  reopened.live.runId = null;
  await reopened.queue.pause('s', null);
  expect(reopened.calls.map(({ id }) => id)).toEqual([later.inputId]);
  const saved = await reopened.queue.snapshot('s');
  expect(Object.keys(saved.quarantinedInputs ?? {})).toEqual(batch);
  expect(saved.batches?.[first.inputId]).toEqual(batch);
  expect(await reopened.queue.cancel('s', first.inputId, saved.revision!, 'cancel')).toMatchObject({
    outcome: 'batched',
    batchInputIds: batch,
  });
  const restored = fixture(reopened.saved());
  restored.live.running = false;
  restored.live.runId = null;
  await restored.queue.pause('s', null);
  expect(restored.calls).toEqual([]);
  restored.accepted.add(first.inputId);
  expect((await restored.queue.snapshot('s')).quarantinedInputs?.[first.inputId]).toBeUndefined();
  expect((await restored.queue.snapshot('s')).quarantinedInputs?.[second.inputId]?.text).toBe(
    'second',
  );
});

it('never includes a later uncertain input in a batch of otherwise ready messages', async () => {
  const initial = fixture();
  const first = await initial.queue.send({
    ...target,
    requestId: 'first',
    mode: 'queue',
    text: 'first',
  });
  const unknown = await initial.queue.send({
    ...target,
    requestId: 'unknown',
    mode: 'queue',
    text: 'unknown',
  });
  const journal = initial.saved();
  const entry = journal.state.pending.find((item) => item.message.id === unknown.inputId)!;
  if (entry.kind !== 'queue') throw new Error('queue entry expected');
  entry.unknownDelivery = true;
  let saved: InputJournal | undefined = journal;
  const batches: string[][] = [];
  const host: InputHost = {
    state: () => ({ running: false, writeInFlight: false, runId: null }),
    load: async () => saved && structuredClone(saved),
    save: async (_sessionId, value) => {
      saved = structuredClone(value);
    },
    prompt: async (_sessionId, _text, _images, _delivery, id) => {
      batches.push([id]);
    },
    promptBatch: async (_sessionId, messages) => {
      batches.push(messages.map((message) => message.id));
    },
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  const queue = new SessionInputQueue(host);
  const snapshot = await queue.snapshot('s');
  await queue.pause('s', null, snapshot.revision);
  expect(batches).toEqual([[first.inputId]]);
  expect((await queue.snapshot('s')).state.pending).toEqual([
    expect.objectContaining({
      unknownDelivery: true,
      message: expect.objectContaining({ id: unknown.inputId }),
    }),
  ]);
});

it('advances past a frozen dispatch only when the exact input is proven accepted', async () => {
  const f = fixture();
  const first = await f.queue.send({ ...target, requestId: 'first', mode: 'queue', text: 'first' });
  const next = await f.queue.send({ ...target, requestId: 'next', mode: 'queue', text: 'next' });
  const journal = f.saved();
  journal.dispatch = { inputId: first.inputId, delivery: 'queue' };
  const reopened = fixture(journal);
  reopened.live.running = false;
  reopened.live.runId = null;
  reopened.accepted.add(first.inputId);
  const snapshot = await reopened.queue.snapshot('s');
  await reopened.queue.pause('s', null, snapshot.revision);
  expect(reopened.calls.map(({ id }) => id)).toEqual([next.inputId]);
  expect((await reopened.queue.snapshot('s')).delivered).toContain(first.inputId);
});

it('does not treat in-memory acceptance as durable proof after a lost dispatch response', async () => {
  let saved: InputJournal | undefined;
  let durable = false;
  let calls = 0;
  const host: InputHost = {
    state: () => ({ running: false, writeInFlight: false, runId: null }),
    load: async () => saved && structuredClone(saved),
    save: async (_sessionId, value) => {
      saved = structuredClone(value);
    },
    prompt: async () => {
      calls++;
      throw new Error('response lost');
    },
    accepted: () => true,
    acceptedDurable: async () => durable,
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  const queue = new SessionInputQueue(host);
  await expect(
    queue.send({ ...target, requestId: 'uncertain', mode: 'queue', text: 'uncertain' }),
  ).rejects.toThrow('response lost');
  let snapshot = await queue.snapshot('s');
  await queue.pause('s', null, snapshot.revision);
  snapshot = await queue.snapshot('s');
  expect(calls).toBe(1);
  expect(snapshot.dispatch).toBeUndefined();
  expect(Object.keys(snapshot.quarantinedInputs ?? {})).toHaveLength(1);
  expect(snapshot.delivered).toEqual([]);
  durable = true;
  snapshot = await queue.snapshot('s');
  expect(snapshot.quarantinedInputs ?? {}).toEqual({});
  await queue.pause('s', null, snapshot.revision);
  expect(calls).toBe(1);
  expect((await queue.snapshot('s')).state.pending).toEqual([]);
});

it('keeps the original dispatch frozen if acceptance evidence becomes unavailable', async () => {
  let saved: InputJournal | undefined,
    checks = 0;
  const host: InputHost = {
    state: () => ({ running: false, writeInFlight: false, runId: null }),
    load: async () => saved && structuredClone(saved),
    save: async (_sessionId, value) => {
      saved = structuredClone(value);
    },
    prompt: async () => {
      throw new Error('dispatch failed');
    },
    acceptedDurable: async () => {
      if (checks++ === 0) return false;
      throw new Error('evidence unavailable');
    },
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  const queue = new SessionInputQueue(host);
  await expect(
    queue.send({ ...target, requestId: 'uncertain', mode: 'queue', text: 'message' }),
  ).rejects.toThrow('dispatch failed');
  expect(saved?.dispatch).toBeDefined();
  expect(saved?.state.paused).toBe('run_failed');
  expect(saved?.state.pending).toHaveLength(1);
});

it('migrates legacy pending lists in their prior recovery order without dispatching', async () => {
  const owner = {
    id: 'owner',
    sessionId: 's',
    text: 'owner',
    images: [],
    source: 'owner' as const,
    createdAt: 1,
    updatedAt: 1,
  };
  const steer = {
    id: 'steer',
    sessionId: 's',
    text: 'steer',
    images: [],
    source: 'agent' as const,
    sender: agent,
    createdAt: 2,
    runId: 'old',
  };
  const legacy = {
    state: {
      sessionId: 's',
      queue: [owner],
      pendingSteers: [steer],
      paused: null,
      writeInFlight: false,
    },
    receipts: {},
    delivered: [],
  } as unknown as InputJournal;
  const f = fixture(legacy);
  f.live.running = false;
  f.live.runId = null;
  const state = await f.queue.snapshot('s');
  expect(state.state.pending.map(({ message }) => message.id)).toEqual(['steer', 'owner']);
  expect(state.state.pending.map(({ kind }) => kind)).toEqual(['queue', 'queue']);
  expect(state.state.pending[0]).toMatchObject({ kind: 'queue', unknownDelivery: true });
  expect((await f.queue.state('s')).queue[0]).toMatchObject({
    id: 'steer',
    deliveryState: 'unknown',
  });
  expect('queue' in f.saved().state).toBe(false);
  // The legacy steer's delivery is unprovable, so it is set aside instead of being replayed or
  // blocking the queue forever. The provable legacy input then runs.
  const recovered = await f.queue.snapshot('s');
  await f.queue.pause('s', null, recovered.revision!);
  expect(f.calls.map(({ id }) => id)).toEqual(['owner']);
  const after = await f.queue.snapshot('s');
  expect(after.quarantinedInputs?.steer?.text).toBe('steer');
  expect(after.quarantineReasons?.steer).toBe('unknown_delivery');
  expect(after.state.pending).toEqual([]);
  expect(await f.queue.cancel('s', 'steer', after.revision!, 'cancel')).toMatchObject({
    outcome: 'unknown',
  });
});

it('recognizes a legacy Agent request whose queue mode was previously normalized to steer', async () => {
  const original = fixture();
  const receipt = await original.queue.send(
    { ...target, requestId: 'legacy-agent', mode: 'steer', text: 'message' },
    'agent',
    agent,
  );
  const saved = original.saved();
  const entry = saved.state.pending[0]!;
  if (entry.kind !== 'steer') throw new Error('steer expected');
  const legacy = {
    ...saved,
    state: {
      sessionId: 's',
      queue: [],
      pendingSteers: [entry.message],
      paused: null,
      writeInFlight: false,
    },
  } as unknown as InputJournal;
  const reopened = fixture(legacy);
  const repeated = await reopened.queue.send(
    { ...target, requestId: 'legacy-agent', mode: 'queue', text: 'message' },
    'agent',
    agent,
  );
  expect(repeated.inputId).toBe(receipt.inputId);
  expect((await reopened.queue.snapshot('s')).state.pending).toHaveLength(1);
  expect(reopened.calls).toEqual([]);
});

it('sets aside an unprovable input so later work proceeds, without replaying or dropping it', async () => {
  const f = fixture();
  const unknown = await f.queue.send({
    ...target,
    requestId: 'unknown',
    mode: 'queue',
    text: 'unknown',
  });
  const later = await f.queue.send({ ...target, requestId: 'later', mode: 'queue', text: 'later' });
  const journal = f.saved();
  const entry = journal.state.pending.find((item) => item.message.id === unknown.inputId)!;
  if (entry.kind !== 'queue') throw new Error('queue entry expected');
  entry.unknownDelivery = true;
  const reopened = fixture(journal);
  reopened.live.running = false;
  reopened.live.runId = null;

  await reopened.queue.pause('s', null);

  // The unprovable input is out of the way and the following work runs.
  expect(reopened.calls.map(({ id }) => id)).toEqual([later.inputId]);
  const after = await reopened.queue.snapshot('s');
  expect(after.state.pending).toEqual([]);
  expect(after.state.paused).toBeNull();
  expect(after.quarantinedInputs?.[unknown.inputId]?.text).toBe('unknown');
  // It was kept, not replayed or deleted: the journal still holds its content and reason.
  const saved = reopened.saved();
  expect(saved.quarantinedInputs?.[unknown.inputId]?.text).toBe('unknown');
  expect(saved.quarantineReasons?.[unknown.inputId]).toBe('unknown_delivery');
  // Reopening must not resurrect it into the queue or the transcript.
  const again = fixture(saved);
  again.live.running = false;
  again.live.runId = null;
  await again.queue.pause('s', null);
  expect(again.calls).toEqual([]);
  expect((await again.queue.snapshot('s')).quarantinedInputs?.[unknown.inputId]?.text).toBe(
    'unknown',
  );
});

it('preserves earlier batch evidence when quarantining an unrelated input', async () => {
  const f = fixture();
  const unknown = await f.queue.send({
    ...target,
    requestId: 'unknown',
    mode: 'queue',
    text: 'unknown',
  });
  const journal = f.saved();
  const entry = journal.state.pending[0]!;
  if (entry.kind !== 'queue') throw new Error('queue entry expected');
  entry.unknownDelivery = true;
  const batch = ['earlier-a', 'earlier-b'];
  journal.delivered.push(...batch);
  journal.batches = Object.fromEntries(batch.map((id) => [id, [...batch]]));
  const reopened = fixture(journal);
  reopened.live.running = false;
  reopened.live.runId = null;

  await reopened.queue.pause('s', null);

  const after = await reopened.queue.snapshot('s');
  expect(Object.keys(after.quarantinedInputs ?? {})).toEqual([unknown.inputId]);
  expect(after.batches).toEqual(journal.batches);
  expect(
    await reopened.queue.cancel('s', batch[0]!, after.revision!, 'cancel-earlier'),
  ).toMatchObject({
    outcome: 'delivered',
    batchInputIds: batch,
  });
});

it('never reports an unproven quarantined input as cancelled', async () => {
  const f = fixture();
  const unknown = await f.queue.send({
    ...target,
    requestId: 'unknown',
    mode: 'queue',
    text: 'unknown',
  });
  const journal = f.saved();
  const entry = journal.state.pending.find((item) => item.message.id === unknown.inputId)!;
  if (entry.kind !== 'queue') throw new Error('queue entry expected');
  entry.unknownDelivery = true;
  const reopened = fixture(journal);
  reopened.live.running = false;
  reopened.live.runId = null;
  await reopened.queue.pause('s', null);
  const before = await reopened.queue.snapshot('s');
  expect(Object.keys(before.quarantinedInputs ?? {})).toEqual([unknown.inputId]);

  const cancelled = await reopened.queue.cancel('s', unknown.inputId, before.revision, 'cancel');
  expect(cancelled.outcome).toBe('unknown');
  const after = await reopened.queue.snapshot('s');
  expect(Object.keys(after.quarantinedInputs ?? {})).toEqual([unknown.inputId]);
  expect(reopened.calls).toEqual([]);
});
