import { expect, it, vi } from './vitest-compat';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { createAgent } from '../src/agent/agent-factory';
import { createAssistantMessageEventStream, fauxAssistantMessage } from '../src/model/native';
import {
  combineResourceSettlements,
  settleResourceResults,
} from '../src/runtime/execution-resources';

it('opens a queued turn only after the stopped execution resources are drained and released', async () => {
  let calls = 0,
    released = false,
    openedAfterRelease = false;
  let releaseDrain!: () => void, drainEntered!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseDrain = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    drainEntered = resolve;
  });
  const runtime = new AgentRuntime({
    faux: true,
    env: {},
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, _context, request) => {
          const stream = createAssistantMessageEventStream();
          const message = fauxAssistantMessage(calls++ === 0 ? 'first' : 'second');
          stream.push({ type: 'start', partial: message });
          if (calls === 1)
            request?.signal?.addEventListener(
              'abort',
              () => {
                stream.push({
                  type: 'error',
                  reason: 'aborted',
                  error: { ...message, stopReason: 'aborted' },
                });
              },
              { once: true },
            );
          else {
            openedAfterRelease = released;
            stream.push({ type: 'done', reason: 'stop', message });
          }
          return stream;
        },
      }),
  });
  runtime.attachExecutionResources({
    revoke: () => {},
    drain: async () => {
      drainEntered();
      await gate;
    },
    release: async () => {
      released = true;
    },
  });
  try {
    const session = await runtime.manager.createSession({ workspaceId: 'ws' });
    await runtime.manager.inputs.send({
      sessionId: session.id,
      requestId: 'first',
      mode: 'queue',
      text: 'first',
    });
    await vi.waitFor(() => expect(calls).toBe(1));
    const next = await runtime.manager.inputs.send({
      sessionId: session.id,
      requestId: 'next',
      mode: 'queue',
      text: 'next',
    });
    const task = runtime.harness.currentTask(session.id)!;
    const stopping = runtime.stopTaskWork(task.id);
    await entered;
    expect(calls).toBe(1);
    expect(
      (await runtime.manager.inputs.snapshot(session.id)).state.pending.map(
        ({ message }) => message.id,
      ),
    ).toContain(next.inputId);
    releaseDrain();
    await stopping;
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(openedAfterRelease).toBe(true);
  } finally {
    releaseDrain();
    await runtime.dispose();
  }
}, 15000);

it('reports the stop as not drained while a resource still holds pending operations', async () => {
  const runtime = new AgentRuntime({
    faux: true,
    env: {},
    createAgent: (options) =>
      createAgent({ ...options, streamFn: () => createAssistantMessageEventStream() }),
  });
  runtime.attachExecutionResources({
    revoke: () => {},
    drain: async () => ({
      leaseId: 'lease-1',
      state: 'active',
      pendingOperationIds: ['operation-1'],
      unknownOperationIds: [],
      released: false,
    }),
    release: async () => ({
      leaseId: 'lease-1',
      state: 'active',
      pendingOperationIds: ['operation-1'],
      unknownOperationIds: [],
      released: false,
    }),
  });
  try {
    const session = await runtime.manager.createSession({ workspaceId: 'ws' });
    await runtime.manager.inputs.send({
      sessionId: session.id,
      requestId: 'pending-resource',
      mode: 'queue',
      text: 'work',
    });
    const task = runtime.harness.currentTask(session.id)!;
    const settlement = await runtime.stopTaskWork(task.id);
    // The Execution is no longer active, but the Host still reports work it has not released.
    expect(
      runtime.harness.store
        .list('execution', { taskId: task.id })
        .some((execution) => ['running', 'waiting_owner'].includes(execution.status)),
    ).toBe(false);
    // One lease reported twice (drain, then release); its final report is what counts.
    expect(settlement).toEqual({
      drained: false,
      pendingOperations: 1,
      unknownOperationIds: [],
    });
  } finally {
    await runtime.dispose();
  }
}, 15000);

it('does not claim settlement when a resource host reports nothing', async () => {
  const runtime = new AgentRuntime({
    faux: true,
    env: {},
    createAgent: (options) =>
      createAgent({ ...options, streamFn: () => createAssistantMessageEventStream() }),
  });
  runtime.attachExecutionResources({
    revoke: () => {},
    drain: async () => undefined,
    release: async () => {},
  });
  try {
    const session = await runtime.manager.createSession({ workspaceId: 'ws' });
    await runtime.manager.inputs.send({
      sessionId: session.id,
      requestId: 'quiet-resource',
      mode: 'queue',
      text: 'work',
    });
    const task = runtime.harness.currentTask(session.id)!;
    expect(await runtime.stopTaskWork(task.id)).toEqual({
      drained: false,
      pendingOperations: null,
      unknownOperationIds: null,
    });
  } finally {
    await runtime.dispose();
  }
}, 15000);

it('does not turn malformed resource reports into empty successful receipts', () => {
  expect(
    settleResourceResults([
      {
        leaseId: 'lease',
        pendingOperationIds: 'pending',
        unknownOperationIds: null,
        released: 'no',
      },
    ]),
  ).toEqual({ drained: false, pendingOperations: null, unknownOperationIds: null });
  expect(
    settleResourceResults([
      {
        leaseId: 'lease',
        state: 'released',
        pendingOperationIds: [],
        unknownOperationIds: ['call'],
        released: true,
      },
    ]),
  ).toEqual({ drained: true, pendingOperations: 0, unknownOperationIds: ['call'] });
  expect(
    settleResourceResults([
      {
        leaseId: 'first',
        state: 'released',
        pendingOperationIds: [],
        unknownOperationIds: ['call'],
        released: true,
      },
      {
        leaseId: 'second',
        state: 'released',
        pendingOperationIds: [],
        unknownOperationIds: ['call'],
        released: true,
      },
    ]).unknownOperationIds,
  ).toBeNull();
  const pending = settleResourceResults([
    {
      leaseId: 'same',
      state: 'revoked',
      pendingOperationIds: ['in-flight'],
      unknownOperationIds: [],
      released: false,
    },
  ]);
  const released = settleResourceResults([
    {
      leaseId: 'same',
      state: 'released',
      pendingOperationIds: [],
      unknownOperationIds: [],
      released: true,
    },
  ]);
  expect(combineResourceSettlements([pending, released])).toMatchObject({
    drained: false,
    pendingOperations: 1,
  });
});
