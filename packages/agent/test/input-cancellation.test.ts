import { expect, it } from './vitest-compat';
import { SessionInputQueue, type InputHost, type InputJournal } from '../src/runtime/input-queue';

function fixture(promptBatch?: InputHost['promptBatch']) {
  const live = { running: true, writeInFlight: false, runId: 'run' as string | null };
  let saved: InputJournal | undefined;
  const accepted = new Set<string>();
  const host: InputHost = {
    state: () => live,
    load: async () => saved && structuredClone(saved),
    save: async (_session, journal) => {
      saved = structuredClone(journal);
    },
    prompt: async () => {},
    promptBatch,
    accepted: (_session, inputId) => accepted.has(inputId),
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
  return {
    queue,
    live,
    accepted,
    saved: () => structuredClone(saved!),
    restore: (journal: InputJournal) => {
      saved = structuredClone(journal);
    },
    reopen: () => new SessionInputQueue(host),
  };
}

it('cancels one queued input using a revision and preserves the other inputs', async () => {
  const { queue } = fixture();
  const inputs = await Promise.all(
    ['one', 'two', 'three'].map((text) =>
      queue.send({ sessionId: 's', requestId: text, mode: 'queue', text }),
    ),
  );
  const revision = (await queue.snapshot('s')).revision!;
  const cancelled = await queue.cancel('s', inputs[1]!.inputId, revision, 'cancel-two');
  expect(cancelled).toMatchObject({
    inputId: inputs[1]!.inputId,
    expectedRevision: revision,
    outcome: 'cancelled',
    batchInputIds: [],
  });
  expect(await queue.cancel('s', inputs[1]!.inputId, revision, 'cancel-two')).toEqual(cancelled);
  expect((await queue.snapshot('s')).state.pending.map((input) => input.message.id)).toEqual([
    inputs[0]!.inputId,
    inputs[2]!.inputId,
  ]);
  await expect(queue.cancel('s', inputs[0]!.inputId, revision, 'stale')).rejects.toMatchObject({
    code: 'AGENT_INPUT_REVISION_CONFLICT',
  });
  const latest = (await queue.snapshot('s')).revision!;
  expect(await queue.cancel('s', inputs[1]!.inputId, latest, 'another-cancel')).toMatchObject({
    outcome: 'already_cancelled',
  });
});

it('reports unknown when a known legacy input has no retained delivery or cancellation state', async () => {
  const { queue } = fixture();
  const input = await queue.send({
    sessionId: 's',
    requestId: 'legacy',
    mode: 'queue',
    text: 'legacy',
  });
  await queue.edit('s', input.inputId, 'remove');
  const revision = (await queue.snapshot('s')).revision!;
  expect(await queue.cancel('s', input.inputId, revision, 'cancel-legacy')).toMatchObject({
    outcome: 'unknown',
  });
});

it('retains legacy in-flight batch membership before reconciling an accepted member', async () => {
  const f = fixture();
  const first = await f.queue.send({
    sessionId: 's',
    requestId: 'one',
    mode: 'queue',
    text: 'one',
  });
  const second = await f.queue.send({
    sessionId: 's',
    requestId: 'two',
    mode: 'queue',
    text: 'two',
  });
  const saved = f.saved();
  delete saved.receipts.one!.receipt.source;
  delete saved.receipts.two!.receipt.source;
  saved.dispatch = {
    inputId: first.inputId,
    inputIds: [first.inputId, second.inputId],
    delivery: 'queue',
  };
  f.restore(saved);
  f.accepted.add(first.inputId);
  f.live.running = false;
  f.live.runId = null;
  const reopened = f.reopen(),
    state = await reopened.snapshot('s');
  expect(
    await reopened.cancel('s', second.inputId, state.revision!, 'cancel-legacy-batch'),
  ).toMatchObject({ outcome: 'batched', batchInputIds: [first.inputId, second.inputId] });
  expect((await reopened.snapshot('s')).state.pending.map((input) => input.message.id)).toEqual([
    second.inputId,
  ]);
});

it('does not invent batch membership for an older delivered input', async () => {
  const f = fixture();
  const input = await f.queue.send({
    sessionId: 's',
    requestId: 'old',
    mode: 'queue',
    text: 'old',
  });
  const saved = f.saved();
  delete saved.receipts.old!.receipt.source;
  saved.state.pending = [];
  saved.delivered = [input.inputId];
  f.restore(saved);
  f.live.running = false;
  f.live.runId = null;
  const reopened = f.reopen(),
    state = await reopened.snapshot('s');
  expect(
    await reopened.cancel('s', input.inputId, state.revision!, 'cancel-old-delivered'),
  ).toMatchObject({ outcome: 'delivered', batchInputIds: null });
});

it('does not cancel a restored dispatch whose acceptance is unknown', async () => {
  const f = fixture();
  const input = await f.queue.send({
    sessionId: 's',
    requestId: 'inflight',
    mode: 'queue',
    text: 'inflight',
  });
  const saved = f.saved();
  saved.dispatch = { inputId: input.inputId, delivery: 'prompt' };
  f.restore(saved);
  f.live.running = false;
  f.live.runId = null;
  const reopened = f.reopen(),
    state = await reopened.snapshot('s');
  expect(
    await reopened.cancel('s', input.inputId, state.revision!, 'cancel-inflight'),
  ).toMatchObject({ outcome: 'unknown' });
  expect((await reopened.snapshot('s')).state.pending.map((message) => message.message.id)).toEqual(
    [input.inputId],
  );
});

it('serializes an idle projection operation without consuming queued Host input', async () => {
  const f = fixture();
  const pending = await f.queue.send(
    { sessionId: 's', requestId: 'host', mode: 'queue', text: 'keep me' },
    'host',
    { kind: 'host', hostId: 'host', label: 'Host' },
  );
  f.live.running = false;
  f.live.runId = null;
  let ran = false;
  await f.queue.withIdleExclusive('s', async () => {
    ran = true;
  });
  expect(ran).toBe(true);
  expect((await f.queue.snapshot('s')).state.pending.map((message) => message.message.id)).toEqual([
    pending.inputId,
  ]);
  f.live.running = true;
  f.live.runId = 'next-run';
  await expect(f.queue.withIdleExclusive('s', async () => {})).rejects.toMatchObject({
    code: 'AGENT_BUSY',
  });
});

it('reports a frozen batch and leaves every member available for the existing dispatch', async () => {
  let failBatch = true;
  const delivered: string[] = [];
  const { queue, live } = fixture(async (_session, messages) => {
    if (failBatch) throw new Error('dispatch failed');
    delivered.push(...messages.map((message) => message.id));
  });
  const first = await queue.send({ sessionId: 's', requestId: 'one', mode: 'queue', text: 'one' });
  const second = await queue.send({ sessionId: 's', requestId: 'two', mode: 'queue', text: 'two' });
  live.running = false;
  live.runId = null;
  await expect(queue.end('s', 'normal', 'run')).rejects.toThrow('dispatch failed');
  let state = await queue.snapshot('s');
  expect(await queue.cancel('s', first.inputId, state.revision!, 'cancel-batch')).toMatchObject({
    outcome: 'batched',
    batchInputIds: [first.inputId, second.inputId],
  });
  state = await queue.snapshot('s');
  expect(state.state.pending.map((input) => input.message.id)).toEqual([
    first.inputId,
    second.inputId,
  ]);
  failBatch = false;
  await queue.pause('s', null, state.revision);
  expect(delivered).toEqual([]);
  state = await queue.snapshot('s');
  expect(await queue.cancel('s', first.inputId, state.revision!, 'cancel-delivered')).toMatchObject(
    {
      outcome: 'batched',
      batchInputIds: [first.inputId, second.inputId],
    },
  );
});

it('waits for an in-flight batch and reports delivery without stopping another member', async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delivered: string[] = [];
  const { queue, live } = fixture(async (_session, messages) => {
    entered();
    await gate;
    delivered.push(...messages.map((message) => message.id));
  });
  const first = await queue.send({ sessionId: 's', requestId: 'one', mode: 'queue', text: 'one' });
  const second = await queue.send({ sessionId: 's', requestId: 'two', mode: 'queue', text: 'two' });
  const before = await queue.snapshot('s');
  live.running = false;
  live.runId = null;
  const dispatch = queue.end('s', 'normal', 'run');
  await started;
  const cancellation = queue.cancel('s', first.inputId, before.revision!, 'cancel-race');
  release();
  await dispatch;
  await expect(cancellation).resolves.toMatchObject({
    outcome: 'delivered',
    batchInputIds: [first.inputId, second.inputId],
  });
  const revision = (await queue.snapshot('s')).revision!;
  expect(await queue.cancel('s', first.inputId, revision, 'cancel-after-batch')).toMatchObject({
    outcome: 'delivered',
  });
  expect(delivered).toEqual([first.inputId, second.inputId]);
});
