import { expect, it } from './vitest-compat';
import { SessionInputQueue, type InputHost, type InputJournal } from '../src/runtime/input-queue';

it('persists an authenticated continuation and dispatches it separately from ordinary Agent inputs', async () => {
  const live = { running: true, writeInFlight: false, runId: 'old' as string | null };
  let saved: InputJournal | undefined;
  const accepted = new Set<string>();
  const deliveries: string[][] = [];
  const host: InputHost = {
    state: () => live,
    load: async () => saved && structuredClone(saved),
    save: async (_id, value) => {
      saved = structuredClone(value);
    },
    prompt: async (
      _id,
      _text,
      _images,
      _mode,
      inputId,
      _source,
      _sender,
      _answer,
      continuation,
    ) => {
      deliveries.push([inputId]);
      if (continuation)
        expect(continuation).toEqual({
          taskId: 'task',
          correlationId: 'question',
          requestId: 'answer',
        });
      accepted.add(inputId);
    },
    promptBatch: async (_id, messages) => {
      deliveries.push(messages.map((message) => message.id));
      for (const message of messages) accepted.add(message.id);
    },
    accepted: (_id, inputId) => accepted.has(inputId),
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
  const sender = {
    role: 'manager' as const,
    agentId: 'manager',
    sessionId: 'manager-session',
    taskId: 'manager-task',
    label: 'Manager',
  };
  const send = (requestId: string) =>
    queue.send({ sessionId: 's', requestId, mode: 'queue', text: requestId }, 'agent', sender);
  const first = await send('first');
  const second = await send('second');
  const answer = await queue.send(
    { sessionId: 's', requestId: 'answer', mode: 'queue', text: 'answer' },
    'agent',
    sender,
    {
      continuation: { taskId: 'task', correlationId: 'question', requestId: 'answer' },
    },
  );
  const last = await send('last');
  expect(
    saved!.state.pending.find((entry) => entry.message.id === answer.inputId)?.message,
  ).toMatchObject({
    continuation: { taskId: 'task', correlationId: 'question', requestId: 'answer' },
  });
  live.running = false;
  live.runId = null;
  await queue.end('s', 'normal', 'old');
  await queue.end('s', 'normal', null);
  await queue.end('s', 'normal', null);
  expect(deliveries).toEqual([[first.inputId, second.inputId], [answer.inputId], [last.inputId]]);
  await expect(
    queue.send({ sessionId: 's', requestId: 'bad', mode: 'steer', text: 'bad' }, 'agent', sender, {
      continuation: { taskId: 'task', correlationId: 'question', requestId: 'bad' },
    }),
  ).rejects.toThrow();
});
