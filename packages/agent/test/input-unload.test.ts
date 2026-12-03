import { expect, it, vi } from './vitest-compat';
import { SessionInputQueue, type InputHost, type InputJournal } from '../src/runtime/input-queue';

it.each(['agent', 'host'] as const)(
  'refuses unload without discarding pending %s messages',
  async (source) => {
    let saved: InputJournal | undefined = {
      state: {
        sessionId: 'session',
        queue: [
          {
            id: 'input',
            sessionId: 'session',
            text: 'pending',
            images: [],
            source,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        pendingSteers: [],
        paused: null,
        writeInFlight: false,
      },
      receipts: {},
      delivered: [],
    } as unknown as InputJournal;
    const host: InputHost = {
      state: () => ({ running: false, writeInFlight: false, runId: null }),
      load: async () => structuredClone(saved),
      save: async (_id, value) => {
        saved = structuredClone(value);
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
    const unload = vi.fn(async () => {});
    await expect(queue.withIdleUnload('session', unload)).rejects.toMatchObject({
      code: 'AGENT_INPUT_PENDING',
    });
    expect(unload).not.toHaveBeenCalled();
    expect(saved?.state.pending.map((message) => message.message.id)).toEqual(['input']);
  },
);
