import { expect, it, vi } from './vitest-compat';
import { AskRegistry, createAskUserTool } from '../src/tools/ask-user.tool';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';
import { HarnessCoordinator } from '../src/harness/coordinator';

const binding = { workspaceId: 'workspace', sessionId: 'session', agentId: 'agent', storeId: null };

it('publishes an unanswered question without waiting, and delivers an accepted answer exactly once', async () => {
  const store = new InMemoryHarnessStore();
  const delivered = vi.fn(async () => {});
  const options = {
    store,
    context: () => ({ binding, taskId: 'task', executionId: 'execution' }),
    onRecoveryAnswered: delivered,
  };
  const registry = new AskRegistry(options);
  const tool = createAskUserTool({
    sessionId: 'session',
    registry,
    now: () => 10,
    nonblocking: true,
  });
  const result = await tool.execute('ask', { question: 'Continue?', options: ['Yes', 'No'] });
  expect(result.details).toMatchObject({ status: 'pending', questionId: 'ask' });
  expect(store.get('owner_request', 'ask')).toMatchObject({
    status: 'pending',
    deliveryMode: 'nonblocking',
    checkpointReady: true,
  });
  await registry.answer('session', 'ask', 'Yes');
  await registry.answer('session', 'ask', 'Yes');
  await expect(registry.answer('session', 'ask', 'No')).rejects.toMatchObject({
    code: 'INVALID_COMMAND',
  });
  expect(delivered).toHaveBeenCalledOnce();
  expect(store.get('owner_request', 'ask')).toMatchObject({ resumeState: 'resuming' });
  registry.observed('session', 'ask', 'ask');
  expect(store.get('owner_request', 'ask')).toMatchObject({
    status: 'answered',
    answer: 'Yes',
    resumeState: 'resumed',
  });
});

it('keeps the question on restart and retries answer delivery after a failed attempt', async () => {
  const store = new InMemoryHarnessStore();
  const context = () => ({ binding, taskId: 'task', executionId: 'execution' });
  const first = new AskRegistry({ store, context });
  await first.post({
    id: 'ask',
    sessionId: 'session',
    question: 'Continue?',
    options: ['Yes'],
    askedAt: 1,
  });
  await first.suspend();
  const deliver = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const recovered = new AskRegistry({ store, context, onRecoveryAnswered: deliver });
  expect(recovered.list()).toEqual([expect.objectContaining({ id: 'ask' })]);
  await recovered.answer('session', 'ask', 'Yes');
  expect(store.get('owner_request', 'ask')).toMatchObject({
    status: 'answered',
    resumeState: 'recovery_needed',
  });
  await recovered.recoverAnswered();
  expect(store.get('owner_request', 'ask')).toMatchObject({ resumeState: 'resuming' });
  recovered.observed('session', 'ask', 'ask');
  expect(store.get('owner_request', 'ask')).toMatchObject({
    status: 'answered',
    resumeState: 'resumed',
  });
  expect(deliver).toHaveBeenCalledTimes(2);
});

it('does not expose an uncheckpointed question if persistence fails or publication is cancelled', async () => {
  const store = new InMemoryHarnessStore();
  const context = () => ({ binding, taskId: 'task', executionId: 'execution' });
  const registry = new AskRegistry({
    store,
    context,
    checkpoint: async () => {
      throw new Error('storage failed');
    },
  });
  await expect(
    registry.post({
      id: 'bad',
      sessionId: 'session',
      question: 'Continue?',
      options: ['Yes'],
      askedAt: 1,
    }),
  ).rejects.toThrow('storage failed');
  expect(registry.has('bad')).toBe(false);
  expect(store.get('owner_request', 'bad')).toMatchObject({
    status: 'cancelled',
    checkpointReady: false,
  });
  const aborted = new AbortController();
  aborted.abort();
  await expect(
    registry.post(
      { id: 'aborted', sessionId: 'session', question: 'Continue?', options: ['Yes'], askedAt: 1 },
      aborted.signal,
    ),
  ).rejects.toMatchObject({ code: 'ABORTED' });
  expect(store.get('owner_request', 'aborted')).toBeNull();
});

it('uses only the exact durable question to settle its registration and keeps an unrelated unknown write', () => {
  const store = new InMemoryHarnessStore();
  const harness = new HarnessCoordinator(store);
  const task = harness.prepare(binding, { id: 'task', origin: 'owner', title: 'work' });
  harness.observe({ type: 'agent-started', sessionId: 'session', runId: 'run', at: 1 });
  const ask = {
    sessionId: 'session',
    runId: 'run',
    toolName: 'ask_user',
    toolCallId: 'ask',
    args: {},
    phase: 'before' as const,
  };
  harness.beforeTool(ask);
  harness.afterTool({ ...ask, phase: 'after', resultStatus: 'pending' });
  expect(harness.unresolvedEffects(task.id)).toMatchObject([{ invocationId: 'ask' }]);
  const record = {
    ...binding,
    id: 'ask',
    revision: 0,
    createdAt: 1,
    updatedAt: 1,
    kind: 'owner_request' as const,
    taskId: task.id,
    executionId: 'wrong-execution',
    toolCallId: 'ask',
    question: 'Continue?',
    options: ['Yes'],
    status: 'pending' as const,
    answer: null,
    answeredAt: null,
    answerChannel: null,
    resumeState: 'recovery_needed' as const,
    checkpointReady: true,
    deliveryMode: 'nonblocking' as const,
  };
  store.put(record, null);
  expect(harness.unresolvedEffects(task.id)).toMatchObject([{ invocationId: 'ask' }]);
  store.put({ ...record, revision: 1, executionId: 'task:execution:run' }, 0);
  expect(harness.unresolvedEffects(task.id)).toEqual([]);
  const write = { ...ask, toolName: 'unknown_writer', toolCallId: 'write' };
  harness.beforeTool(write);
  harness.afterTool({ ...write, phase: 'after', resultStatus: 'unknown' });
  expect(harness.unresolvedEffects(task.id)).toMatchObject([
    { invocationId: 'write', effect: 'unknown' },
  ]);
  expect(harness.resumeTask(task.id)).toMatchObject({
    status: 'queued',
    checkpoint: { ownerAnswerReadOnly: false },
  });
  expect(harness.resumeTaskForOwnerAnswer(task.id)).toMatchObject({
    status: 'queued',
    checkpoint: { ownerAnswerReadOnly: false },
  });
  harness.observe({ type: 'agent-started', sessionId: 'session', runId: 'answer-run', at: 20 });
  const next = { sessionId: 'session', runId: 'answer-run', args: {}, phase: 'before' as const };
  expect(
    harness.beforeTool({ ...next, toolName: 'agent_task_read_report', toolCallId: 'read' }),
  ).toBeUndefined();
  expect(
    harness.beforeTool({ ...next, toolName: 'ask_user', toolCallId: 'next-question' }),
  ).toBeUndefined();
  expect(
    harness.beforeTool({ ...next, toolName: 'present_result', toolCallId: 'next-result' }),
  ).toBeUndefined();
  expect(
    harness.beforeTool({ ...next, toolName: 'file_write', toolCallId: 'write-again' }),
  ).toBeUndefined();
  expect(
    harness.beforeTool({ ...next, toolName: 'unclassified_tool', toolCallId: 'unknown' }),
  ).toBeUndefined();
  store.put(
    {
      ...record,
      revision: 2,
      executionId: 'task:execution:run',
      status: 'answered',
      answer: 'Yes',
    },
    1,
  );
  expect(harness.finishTask(task.id, 'succeeded')?.status).toBe('queued');
  expect(harness.unresolvedEffects(task.id)).toEqual(
    expect.arrayContaining([expect.objectContaining({ invocationId: 'write', status: 'unknown' })]),
  );
  expect(harness.currentTask('session')?.checkpoint.effectRecoveryPending).toBe(false);
});

it.each(['agent_tasks_list', 'agent_task_read_report'])(
  'does not classify the native %s observation as a write',
  (toolName) => {
    const store = new InMemoryHarnessStore();
    const harness = new HarnessCoordinator(store);
    const task = harness.prepare(binding, { id: 'task', origin: 'owner', title: 'work' });
    harness.observe({ type: 'agent-started', sessionId: 'session', runId: 'run', at: 1 });
    const audit = {
      sessionId: 'session',
      runId: 'run',
      toolName,
      toolCallId: 'read',
      args: {},
      phase: 'before' as const,
    };
    harness.beforeTool(audit);
    harness.afterTool({ ...audit, phase: 'after', resultStatus: 'returned' });
    expect(
      store.list('journal', { taskId: task.id }).find((row) => row.type === 'tool.started')?.data
        .effect,
    ).toBe('read');
    expect(harness.unresolvedEffects(task.id)).toEqual([]);
  },
);

it('uses the Host read classification only for the exact plugin call during effect recovery', () => {
  const store = new InMemoryHarnessStore();
  const plugin = {
    pluginId: 'host.work',
    pluginVersion: '1',
    implementationHash: null,
    manifestHash: 'a'.repeat(64),
    actionRef: 'work',
    toolSchemaVersion: '1',
    resultSchemaId: 'work.result',
    resultVersion: 1,
    effectClass: 'write' as const,
  };
  const harness = new HarnessCoordinator(
    store,
    () => 10,
    (audit) =>
      audit.plugin?.pluginId === 'host.work' &&
      (audit.args as { action?: string }).action === 'get',
  );
  const task = harness.prepare(binding, { id: 'task', origin: 'owner', title: 'work' });
  harness.observe({ type: 'agent-started', sessionId: 'session', runId: 'run', at: 1 });
  const first = {
    sessionId: 'session',
    runId: 'run',
    toolName: 'work',
    toolCallId: 'unknown-write',
    args: { action: 'start' },
    phase: 'before' as const,
    plugin,
  };
  expect(harness.beforeTool(first)).toBeUndefined();
  harness.afterTool({ ...first, phase: 'after', resultStatus: 'unknown' });
  harness.resumeTaskForOwnerAnswer(task.id);
  harness.observe({ type: 'agent-started', sessionId: 'session', runId: 'answer', at: 20 });
  const next = { ...first, runId: 'answer', toolCallId: 'read', args: { action: 'get' } };
  expect(harness.beforeTool(next)).toBeUndefined();
  expect(
    store.list('journal', { taskId: task.id }).find((row) => row.data.invocationId === 'read')?.data
      .effect,
  ).toBe('read');
  expect(
    harness.beforeTool({ ...next, toolCallId: 'new-write', args: { action: 'start' } }),
  ).toBeUndefined();
  expect(
    harness.beforeTool({ ...next, toolCallId: 'other', plugin: { ...plugin, pluginId: 'other' } }),
  ).toBeUndefined();
});

it('resolves a same-millisecond completed observation regardless of random journal ids', () => {
  const store = new InMemoryHarnessStore();
  const harness = new HarnessCoordinator(store);
  const task = harness.prepare(binding, { id: 'task', origin: 'owner', title: 'work' });
  const common = {
    ...binding,
    kind: 'journal' as const,
    revision: 0,
    createdAt: 9,
    updatedAt: 9,
    taskId: task.id,
    executionId: 'execution',
  };
  store.put(
    {
      ...common,
      id: 'z-start',
      type: 'tool.started',
      data: {
        invocationId: 'read',
        toolName: 'agent_task_read_report',
        effect: 'read',
        contract: {},
      },
    },
    null,
  );
  store.put(
    {
      ...common,
      id: 'a-complete',
      type: 'tool.completed',
      data: { invocationId: 'read', toolName: 'agent_task_read_report', resultStatus: 'returned' },
    },
    null,
  );
  expect(harness.unresolvedEffects(task.id)).toEqual([]);
});
