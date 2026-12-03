import { expect, it } from './vitest-compat';
import { SessionInputQueue, type InputHost, type InputJournal } from '../src/runtime/input-queue';

function setup() {
  const live = new Map([
    ['old', { running: true, writeInFlight: false, runId: 'r' as string | null }],
    ['new', { running: true, writeInFlight: false, runId: 'n' as string | null }],
  ]);
  const saved = new Map<string, InputJournal>();
  const delivered: string[] = [];
  const host: InputHost = {
    state: (id) => live.get(id)!,
    load: async (id) => (saved.has(id) ? structuredClone(saved.get(id)!) : undefined),
    save: async (id, journal) => {
      saved.set(id, structuredClone(journal));
    },
    transferJournals: async (value) => {
      if (
        (saved.get(value.sourceSessionId)?.revision ?? 0) !== value.expectedSourceRevision ||
        (saved.get(value.targetSessionId)?.revision ?? 0) !== value.expectedTargetRevision
      )
        throw Object.assign(new Error('AGENT_INPUT_REVISION_CONFLICT'), {
          code: 'AGENT_INPUT_REVISION_CONFLICT',
        });
      saved.set(value.sourceSessionId, structuredClone(value.sourceJournal));
      saved.set(value.targetSessionId, structuredClone(value.targetJournal));
    },
    prompt: async (_sessionId, _text, _images, _delivery, id) => {
      delivered.push(id);
    },
    accepted: () => false,
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  return { queue: new SessionInputQueue(host), saved, delivered, live, host };
}

it('waits for compaction before transferring inputs admitted during it', async () => {
  const f = setup();
  f.live.get('old')!.running = false;
  f.live.get('old')!.runId = null;
  f.live.get('new')!.running = false;
  f.live.get('new')!.runId = null;
  let started!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const compacting = f.queue.withIdleCompaction('old', async () => {
    started();
    await gate;
  });
  await entered;
  const item = await f.queue.send({
    sessionId: 'old',
    requestId: 'queued-during-compact',
    mode: 'queue',
    text: 'waiting',
  });
  const source = await f.queue.snapshot('old');
  const target = await f.queue.snapshot('new');
  let moved = false;
  const transfer = f.queue
    .transfer('old', 'new', 'after-compact', source.revision!, target.revision!, 'gate')
    .then((receipt) => {
      moved = true;
      return receipt;
    });
  await Promise.resolve();
  expect(moved).toBe(false);
  expect(f.delivered).toEqual([]);
  release();
  await compacting;
  expect((await transfer).inputs.map((input) => input.inputId)).toEqual([item.inputId]);
  expect(f.saved.get('old')?.state.pending).toEqual([]);
  expect(f.saved.get('new')?.state.pending.map(({ message }) => message.id)).toEqual([
    item.inputId,
  ]);
});

it('atomically transfers ordered queue entries and routes later old-target sends through a durable gate', async () => {
  const f = setup();
  f.queue.holdAuto('old', 'test');
  const first = await f.queue.send({
    sessionId: 'old',
    requestId: 'first',
    mode: 'queue',
    text: 'first',
  });
  const second = await f.queue.send(
    { sessionId: 'old', requestId: 'second', mode: 'steer', text: 'second' },
    'host',
    { kind: 'host', hostId: 'h', label: 'Host' },
  );
  f.live.get('old')!.running = false;
  f.live.get('old')!.runId = null;
  f.live.get('new')!.running = false;
  f.live.get('new')!.runId = null;
  const target = await f.queue.snapshot('new');
  f.live.get('old')!.running = false;
  f.live.get('old')!.runId = null;
  f.live.get('new')!.running = false;
  f.live.get('new')!.runId = null;
  const moved = await f.queue.transfer(
    'old',
    'new',
    'transfer-1',
    f.saved.get('old')!.revision!,
    target.revision!,
    'migration-1',
  );
  expect(moved.inputs.map(({ inputId }) => inputId)).toEqual([second.inputId, first.inputId]);
  expect(moved.inputs.map(({ deliveryState }) => deliveryState)).toEqual(['pending', 'pending']);
  expect(f.saved.get('old')).toMatchObject({
    state: { pending: [] },
    inputRedirect: { targetSessionId: 'new' },
  });
  expect(f.saved.get('new')!.state.pending.map(({ message }) => message.id)).toEqual([
    second.inputId,
    first.inputId,
  ]);
  expect(f.saved.get('new')!.state.pending.map(({ priority }) => priority ?? false)).toEqual([
    true,
    false,
  ]);
  const later = await f.queue.send({
    sessionId: 'old',
    requestId: 'later',
    mode: 'queue',
    text: 'later',
  });
  expect(later.sessionId).toBe('old');
  expect(f.saved.get('new')!.state.pending.map(({ message }) => message.id)).toEqual([
    second.inputId,
    first.inputId,
    later.inputId,
  ]);
  expect(f.saved.get('new')!.migrationHolds).toEqual({ 'migration-1': null });
  expect(f.delivered).toEqual([]);
});

it('does not move a pending input that is bound to its original Session', async () => {
  const f = setup();
  f.queue.holdAuto('old', 'test');
  const sender = {
    role: 'agent' as const,
    agentId: 'sender',
    sessionId: 'sender-session',
    taskId: null,
    label: 'Sender',
  };
  const receipt = await f.queue.send(
    { sessionId: 'old', requestId: 'exact', mode: 'queue', text: 'question' },
    'agent',
    sender,
    { exactSession: true },
  );
  f.live.get('old')!.running = false;
  f.live.get('old')!.runId = null;
  f.live.get('new')!.running = false;
  f.live.get('new')!.runId = null;
  const source = await f.queue.snapshot('old');
  const target = await f.queue.snapshot('new');
  await expect(
    f.queue.transfer('old', 'new', 'transfer-exact', source.revision!, target.revision!),
  ).rejects.toMatchObject({ code: 'AGENT_INPUT_BOUND_TO_SESSION' });
  expect((await f.queue.snapshot('old')).state.pending[0]?.message.id).toBe(receipt.inputId);
  expect((await f.queue.snapshot('new')).state.pending).toEqual([]);
});

it('moves only a Host-approved legacy owner input and retains proof across restart', async () => {
  const f = setup();
  f.queue.holdAuto('old', 'test');
  f.queue.holdAuto('new', 'test');
  const owner = await f.queue.send(
    { sessionId: 'old', requestId: 'old-owner', mode: 'queue', text: 'merchant request' },
    'owner',
    undefined,
    { exactSession: true },
  );
  const ordinary = await f.queue.send({
    sessionId: 'old',
    requestId: 'ordinary',
    mode: 'queue',
    text: 'next',
  });
  f.live.get('old')!.running = false;
  f.live.get('new')!.running = false;
  const source = await f.queue.snapshot('old');
  const target = await f.queue.snapshot('new');
  const approved = [{ inputId: owner.inputId, requestId: 'old-owner' }];
  await expect(
    f.queue.transfer('old', 'new', 'move', source.revision!, target.revision!, 'migration'),
  ).rejects.toMatchObject({ code: 'AGENT_INPUT_BOUND_TO_SESSION' });
  await expect(
    f.queue.transfer('old', 'new', 'move', source.revision!, target.revision!, 'migration', null, [
      { ...approved[0]!, requestId: 'wrong' },
    ]),
  ).rejects.toMatchObject({ code: 'AGENT_INPUT_SESSION_RELEASE_FORBIDDEN' });
  const receipt = await f.queue.transfer(
    'old',
    'new',
    'move',
    source.revision!,
    target.revision!,
    'migration',
    null,
    approved,
  );
  expect(receipt.inputs.map((item) => item.inputId)).toEqual([owner.inputId, ordinary.inputId]);
  expect(receipt.inputs[0]).toMatchObject({
    originalRequestId: 'old-owner',
    releasedSessionBinding: true,
    deliveryState: 'pending',
  });
  expect(receipt.inputs[0]!.message.exactSession).toBeUndefined();
  expect(receipt.inputs[1]!.releasedSessionBinding).toBeUndefined();
  expect(f.delivered).toEqual([]);
  const restarted = new SessionInputQueue(f.host);
  expect(
    await restarted.transfer(
      'old',
      'new',
      'move',
      source.revision!,
      target.revision!,
      'migration',
      null,
      approved,
    ),
  ).toEqual(receipt);
  await expect(
    restarted.transfer('old', 'new', 'move', source.revision!, target.revision!, 'migration'),
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect((await restarted.snapshot('new')).state.pending.map(({ message }) => message.id)).toEqual([
    owner.inputId,
    ordinary.inputId,
  ]);
  expect(f.delivered).toEqual([]);
});

it("cannot release another Agent's bound input even with an approved owner input", async () => {
  const f = setup();
  f.queue.holdAuto('old', 'test');
  const owner = await f.queue.send(
    { sessionId: 'old', requestId: 'owner', mode: 'queue', text: 'owner' },
    'owner',
    undefined,
    { exactSession: true },
  );
  const sender = {
    role: 'agent' as const,
    agentId: 'sender',
    sessionId: 'sender-session',
    taskId: null,
    label: 'Sender',
  };
  const agent = await f.queue.send(
    { sessionId: 'old', requestId: 'agent', mode: 'queue', text: 'private question' },
    'agent',
    sender,
    { exactSession: true },
  );
  f.live.get('old')!.running = false;
  f.live.get('new')!.running = false;
  const source = await f.queue.snapshot('old'),
    target = await f.queue.snapshot('new');
  await expect(
    f.queue.transfer('old', 'new', 'move', source.revision!, target.revision!, 'migration', null, [
      { inputId: owner.inputId, requestId: 'owner' },
      { inputId: agent.inputId, requestId: 'agent' },
    ]),
  ).rejects.toMatchObject({ code: 'AGENT_INPUT_SESSION_RELEASE_FORBIDDEN' });
  expect((await f.queue.snapshot('old')).state.pending.map(({ message }) => message.id)).toEqual([
    owner.inputId,
    agent.inputId,
  ]);
  expect((await f.queue.snapshot('new')).state.pending).toEqual([]);
  expect(f.saved.get('old')?.inputRedirect).toBeUndefined();
});

it.each([
  'unknown',
  'batch',
  'dispatch',
  'wrong-receipt',
  'duplicate-receipt',
  'invalid-binding',
] as const)('does not release an exact owner input with %s evidence', async (kind) => {
  const f = setup();
  f.queue.holdAuto('old', 'test');
  const owner = await f.queue.send(
    { sessionId: 'old', requestId: 'owner', mode: 'queue', text: 'owner' },
    'owner',
    undefined,
    { exactSession: true },
  );
  const saved = f.saved.get('old')!;
  if (kind === 'unknown')
    (saved.state.pending[0] as { unknownDelivery?: boolean }).unknownDelivery = true;
  if (kind === 'batch') saved.batches = { [owner.inputId]: [owner.inputId, 'other'] };
  if (kind === 'dispatch') saved.dispatch = { inputId: owner.inputId, delivery: 'queue' };
  if (kind === 'wrong-receipt') saved.receipts.owner!.receipt.source = 'host';
  if (kind === 'duplicate-receipt') saved.receipts.alias = structuredClone(saved.receipts.owner!);
  if (kind === 'invalid-binding')
    (saved.state.pending[0]!.message as { exactSession?: unknown }).exactSession = false;
  f.live.get('old')!.running = false;
  f.live.get('new')!.running = false;
  const restarted = new SessionInputQueue(f.host);
  restarted.holdAuto('old', 'test');
  const source = await restarted.snapshot('old'),
    target = await restarted.snapshot('new');
  await expect(
    restarted.transfer(
      'old',
      'new',
      'move',
      source.revision!,
      target.revision!,
      'migration',
      null,
      [{ inputId: owner.inputId, requestId: 'owner' }],
    ),
  ).rejects.toMatchObject({
    code:
      kind === 'invalid-binding'
        ? 'AGENT_INPUT_JOURNAL_INVALID'
        : 'AGENT_INPUT_SESSION_RELEASE_FORBIDDEN',
  });
  expect(f.saved.get('old')?.inputRedirect).toBeUndefined();
  expect((await restarted.snapshot('new')).state.pending).toEqual([]);
  expect(f.delivered).toEqual([]);
});

it('restores a real owner-question pause when the migration gate is released', async () => {
  const f = setup();
  f.live.get('old')!.running = false;
  f.live.get('old')!.runId = null;
  f.live.get('new')!.running = false;
  f.live.get('new')!.runId = null;
  const initialTarget = await f.queue.snapshot('new');
  const waiting = await f.queue.pause('new', 'waiting_for_user', initialTarget.revision);
  const gated = await f.queue.pause(
    'new',
    'owner',
    (await f.queue.snapshot('new')).revision,
    'batch',
  );
  const source = await f.queue.snapshot('old');
  const target = await f.queue.snapshot('new');
  await f.queue.transfer(
    'old',
    'new',
    'transfer-empty',
    source.revision!,
    target.revision!,
    'batch',
  );
  const afterTransfer = await f.queue.snapshot('new');
  await f.queue.pause('new', null, afterTransfer.revision, 'batch');
  expect((await f.queue.snapshot('new')).state.paused).toBe('waiting_for_user');
  expect(waiting.sessionId).toBe('new');
  expect(gated.sessionId).toBe('new');
});

it('restores an initially unpaused destination when an empty migration gate is released', async () => {
  const f = setup();
  f.live.get('old')!.running = false;
  f.live.get('old')!.runId = null;
  f.live.get('new')!.running = false;
  f.live.get('new')!.runId = null;
  const source = await f.queue.snapshot('old');
  const target = await f.queue.snapshot('new');
  await f.queue.pause('new', 'owner', target.revision, 'empty-migration');
  const gatedTarget = await f.queue.snapshot('new');
  await f.queue.transfer(
    'old',
    'new',
    'transfer-empty-2',
    source.revision!,
    gatedTarget.revision!,
    'empty-migration',
  );
  const afterTransfer = await f.queue.snapshot('new');
  await f.queue.pause('new', null, afterTransfer.revision, 'empty-migration');
  expect((await f.queue.snapshot('new')).state.paused).toBeNull();
  expect(f.saved.get('new')!.migrationHolds).toBeUndefined();
});

it('moves uncertain dispatch and held owner answers as evidence without replay', async () => {
  const f = setup();
  const message = {
    id: 'uncertain',
    sessionId: 'old',
    text: 'possibly sent',
    images: [],
    source: 'owner' as const,
    createdAt: 1,
    updatedAt: 1,
  };
  const heldAnswer = {
    id: 'held-answer',
    sessionId: 'old',
    text: 'yes',
    images: [],
    source: 'owner' as const,
    ownerAnswer: { kind: 'owner-answer' as const, requestId: 'question', toolCallId: 'call' },
    createdAt: 2,
    updatedAt: 2,
  };
  f.saved.set('old', {
    revision: 7,
    state: {
      sessionId: 'old',
      pending: [{ kind: 'queue', message }],
      paused: null,
      writeInFlight: false,
    },
    receipts: {
      request: {
        signature: 'sig',
        receipt: {
          inputId: 'uncertain',
          sessionId: 'old',
          requested: 'queue',
          applied: 'queue',
          redirect: null,
        },
      },
    },
    delivered: [],
    dispatch: { inputId: 'uncertain', delivery: 'queue' },
    heldOwnerAnswers: { 'held-answer': heldAnswer },
  });
  const target = await f.queue.snapshot('new');
  f.live.get('old')!.running = false;
  f.live.get('old')!.runId = null;
  f.live.get('new')!.running = false;
  f.live.get('new')!.runId = null;
  const source = await f.queue.snapshot('old');
  const moved = await f.queue.transfer(
    'old',
    'new',
    'transfer-unknown',
    source.revision!,
    target.revision!,
    'migration-unknown',
  );
  expect(moved.inputs[0]).toMatchObject({
    inputId: 'uncertain',
    originalRequestId: 'request',
    deliveryState: 'unknown',
  });
  expect(moved.inputs[1]).toMatchObject({
    inputId: 'held-answer',
    deliveryState: 'unknown',
    message: { ownerAnswer: { requestId: 'question', toolCallId: 'call' } },
  });
  expect(f.saved.get('new')!.dispatch).toBeUndefined();
  expect(f.saved.get('new')!.state.pending[0]).toMatchObject({
    kind: 'queue',
    unknownDelivery: true,
  });
  expect(f.saved.get('new')!.heldOwnerAnswers?.['held-answer']).toMatchObject({ sessionId: 'new' });
  expect(f.saved.get('old')!.heldOwnerAnswers).toEqual({});
  expect(f.delivered).toEqual([]);
});
