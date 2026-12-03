import { expect, it, vi } from './vitest-compat';
import { SessionInputQueue, type InputHost, type InputJournal } from '../src/runtime/input-queue';
import { convertToLlm } from '../src/core/messages';

const answer = { kind: 'owner-answer' as const, requestId: 'question', toolCallId: 'call' };
const input = {
  sessionId: 'session',
  requestId: 'answer-request',
  mode: 'steer' as const,
  text: 'answer',
};

it('excludes an unconfirmed answer from later model requests without hiding normal inputs', () => {
  const pending = Object.assign(
    { role: 'user' as const, content: 'unconfirmed answer', timestamp: 1 },
    { miaoOwnerAnswer: answer, miaoOwnerAnswerCheckpoint: 'unconfirmed' },
  );
  const confirmed = Object.assign(
    { role: 'user' as const, content: 'confirmed answer', timestamp: 2 },
    { miaoOwnerAnswer: answer, miaoOwnerAnswerCheckpoint: 'confirmed' },
  );
  const ordinary = { role: 'user' as const, content: 'ordinary message', timestamp: 3 };
  expect(convertToLlm([pending, confirmed, ordinary]).map((message) => message.content)).toEqual([
    'confirmed answer',
    'ordinary message',
  ]);
});

function fixture() {
  let saved: InputJournal | undefined;
  const accepted = new Set<string>();
  const live = { running: false, writeInFlight: false, runId: null as string | null };
  const prompt = vi.fn(async () => {});
  const host: InputHost = {
    state: () => live,
    load: async () => saved && structuredClone(saved),
    save: async (_session, value) => {
      saved = structuredClone(value);
    },
    prompt,
    accepted: (_session, id) => accepted.has(id),
    steer: () => {},
    replaceSteers: () => {},
    clear: () => {},
    abort: async () => {},
    idle: async () => {},
    changed: () => {},
    delivered: () => {},
    validate: () => {},
  };
  return {
    host,
    live,
    accepted,
    prompt,
    read: () => structuredClone(saved!),
    write: (value: InputJournal) => {
      saved = structuredClone(value);
    },
  };
}

it('keeps an unconfirmed dispatched answer after restart instead of sending it again', async () => {
  const f = fixture();
  const first = new SessionInputQueue(f.host);
  const receipt = await first.send(input, 'owner', undefined, { ownerAnswer: answer });
  expect(f.prompt).toHaveBeenCalledOnce();
  expect((await first.state('session')).queue).toEqual([]);
  const reopened = new SessionInputQueue(f.host);
  await expect(
    reopened.send(input, 'owner', undefined, { ownerAnswer: answer }),
  ).rejects.toMatchObject({ code: 'OWNER_ANSWER_DELIVERY_UNKNOWN' });
  expect(f.prompt).toHaveBeenCalledOnce();
  expect((await reopened.snapshot('session')).heldOwnerAnswers?.[receipt.inputId]?.id).toBe(
    receipt.inputId,
  );
  await reopened.send({
    sessionId: 'session',
    requestId: 'new-message',
    mode: 'queue',
    text: 'Continue another topic',
  });
  expect(f.prompt).toHaveBeenCalledTimes(2);
  expect(f.prompt.mock.calls[1]?.[1]).toBe('Continue another topic');
  expect((await reopened.snapshot('session')).heldOwnerAnswers?.[receipt.inputId]?.id).toBe(
    receipt.inputId,
  );
});

it('reconciles an input found in the durable transcript after restart without replay', async () => {
  const f = fixture();
  const first = new SessionInputQueue(f.host);
  const receipt = await first.send(input, 'owner', undefined, { ownerAnswer: answer });
  f.accepted.add(receipt.inputId);
  const reopened = new SessionInputQueue(f.host);
  expect(await reopened.send(input, 'owner', undefined, { ownerAnswer: answer })).toEqual(receipt);
  expect(f.prompt).toHaveBeenCalledOnce();
  expect((await reopened.snapshot('session')).delivered).toContain(receipt.inputId);
});

it('resolves a held answer when its exact durable transcript evidence becomes available', async () => {
  const f = fixture();
  const first = new SessionInputQueue(f.host);
  const receipt = await first.send(input, 'owner', undefined, { ownerAnswer: answer });
  const reopened = new SessionInputQueue(f.host);
  await expect(
    reopened.send(input, 'owner', undefined, { ownerAnswer: answer }),
  ).rejects.toMatchObject({ code: 'OWNER_ANSWER_DELIVERY_UNKNOWN' });
  f.accepted.add(receipt.inputId);
  expect(await reopened.send(input, 'owner', undefined, { ownerAnswer: answer })).toEqual(receipt);
  expect(f.prompt).toHaveBeenCalledOnce();
  expect((await reopened.snapshot('session')).heldOwnerAnswers?.[receipt.inputId]).toBeUndefined();
});

it('moves a failed live steer out of the queue while allowing unrelated input', async () => {
  const f = fixture();
  f.live.running = true;
  const queue = new SessionInputQueue(f.host);
  const receipt = await queue.send(input, 'owner', undefined, { ownerAnswer: answer });
  await queue.holdOwnerAnswerForReview('session', receipt.inputId);
  expect((await queue.snapshot('session')).heldOwnerAnswers?.[receipt.inputId]).toMatchObject({
    ownerAnswer: answer,
  });
  f.live.running = false;
  await queue.send({ sessionId: 'session', requestId: 'another', mode: 'queue', text: 'Continue' });
  expect(f.prompt).toHaveBeenCalledOnce();
  await expect(
    queue.send(input, 'owner', undefined, { ownerAnswer: answer }),
  ).rejects.toMatchObject({ code: 'OWNER_ANSWER_DELIVERY_UNKNOWN' });
});

it('rejects attempts to reuse an input request for another question', async () => {
  const f = fixture();
  const queue = new SessionInputQueue(f.host);
  await queue.send(input, 'owner', undefined, { ownerAnswer: answer });
  await expect(
    queue.send(input, 'owner', undefined, { ownerAnswer: { ...answer, requestId: 'other' } }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(f.prompt).toHaveBeenCalledOnce();
});

it('upgrades a legacy queued answer using its existing receipt and delivers it once', async () => {
  const f = fixture();
  f.live.running = true;
  const original = await new SessionInputQueue(f.host).send(input, 'owner');
  f.live.running = false;
  const reopened = new SessionInputQueue(f.host);
  expect(await reopened.send(input, 'owner', undefined, { ownerAnswer: answer })).toEqual(original);
  expect(f.prompt).toHaveBeenCalledOnce();
  expect((await reopened.snapshot('session')).state.pending[0]?.message.ownerAnswer).toEqual(
    answer,
  );
});

it('does not replay a legacy dispatched answer with no durable acceptance evidence', async () => {
  const f = fixture();
  f.live.running = true;
  const original = await new SessionInputQueue(f.host).send(input, 'owner');
  const saved = f.read();
  const pending = saved.state.pending.shift()!;
  saved.state.pending.push({
    kind: 'queue',
    message: { ...pending.message, updatedAt: pending.message.createdAt },
  });
  saved.dispatch = { inputId: original.inputId, delivery: 'prompt' };
  f.write(saved);
  f.live.running = false;
  const reopened = new SessionInputQueue(f.host);
  await expect(
    reopened.send(input, 'owner', undefined, { ownerAnswer: answer }),
  ).rejects.toMatchObject({ code: 'OWNER_ANSWER_DELIVERY_UNKNOWN' });
  expect(f.prompt).not.toHaveBeenCalled();
});
