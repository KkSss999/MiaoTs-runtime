import { expect, it } from './vitest-compat';
import { SessionInputQueue, type InputHost, type InputJournal } from '../src/runtime/input-queue';

function fixture() {
  const live = { running: true, writeInFlight: false, runId: 'run-old' as string | null };
  let stored: InputJournal | undefined;
  let queue!: SessionInputQueue;
  const host: InputHost = {
    state: () => live,
    taskForInput: (_sessionId, runId) =>
      runId === 'run-old' && live.runId === runId ? 'old-task' : null,
    load: async () => stored && structuredClone(stored),
    save: async (_id, journal) => {
      stored = structuredClone(journal);
    },
    prompt: async (sessionId, _text, _images, _delivery, inputId) => {
      await queue.associateDispatched(sessionId, [inputId], 'new-task');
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
  queue = new SessionInputQueue(host);
  return { queue, live };
}

it('links a steer only after the exact live run observes its input id', async () => {
  const { queue } = fixture();
  const receipt = await queue.send({
    sessionId: 'session',
    requestId: 'request',
    mode: 'steer',
    text: 'steer',
  });
  expect((await queue.snapshot('session')).taskAssociations?.[receipt.inputId]).toBeUndefined();
  await queue.observed('session', 'steer', [], 'run-old', receipt.inputId);
  expect((await queue.snapshot('session')).taskAssociations?.[receipt.inputId]).toEqual({
    taskId: 'old-task',
  });
});

it('does not attribute an untagged message to a pending steer with identical text', async () => {
  const { queue } = fixture();
  const receipt = await queue.send({
    sessionId: 'session',
    requestId: 'request',
    mode: 'steer',
    text: 'same text',
  });
  await queue.observed('session', 'same text', [], 'run-old');
  const journal = await queue.snapshot('session');
  expect(journal.state.pending.map((message) => message.message.id)).toEqual([receipt.inputId]);
  expect(journal.taskAssociations?.[receipt.inputId]).toBeUndefined();
});

it('keeps an unobserved steer unassociated when the old run stops and links its later Task', async () => {
  const { queue, live } = fixture();
  const receipt = await queue.send({
    sessionId: 'session',
    requestId: 'request',
    mode: 'steer',
    text: 'steer',
  });
  live.running = false;
  live.runId = null;
  await queue.end('session', 'stopped', 'run-old');
  const stopped = await queue.snapshot('session');
  expect(stopped.state.paused).toBe('run_stopped');
  expect(stopped.taskAssociations?.[receipt.inputId]).toBeUndefined();
  await queue.pause('session', null);
  expect((await queue.snapshot('session')).taskAssociations?.[receipt.inputId]).toEqual({
    taskId: 'new-task',
  });
});
