import { createHash } from 'node:crypto';
import { describe, expect, it } from './vitest-compat';
import {
  safeAgentError,
  type HarnessBinding,
  type HarnessOwnerRequest,
  type MiaoAgentEvent,
} from '../src/foundation/contracts';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';
import { HarnessCoordinator } from '../src/harness/coordinator';
import type { ToolCallAudit } from '../src/agent/miao-agent';

const binding = (sessionId = 'session-1'): HarnessBinding => ({
  workspaceId: 'workspace-1',
  sessionId,
  agentId: 'agent-1',
  storeId: null,
});

function started(sessionId = 'session-1', runId = 'run-1', at = 1): MiaoAgentEvent {
  return { type: 'agent-started', at, sessionId, runId };
}

function idle(
  sessionId = 'session-1',
  runId = 'run-1',
  at = 10,
  error?: { code: 'RUNTIME_ERROR'; message: string },
): MiaoAgentEvent {
  return {
    type: 'agent-idle',
    at,
    sessionId,
    runId,
    state: {
      sessionId,
      status: error ? 'error' : 'idle',
      updatedAt: at,
      ...(error ? { error } : {}),
    },
  };
}

function ownerRequest(overrides: Partial<HarnessOwnerRequest> = {}): HarnessOwnerRequest {
  return {
    kind: 'owner_request',
    id: 'owner-request-1',
    revision: 0,
    createdAt: 4,
    updatedAt: 4,
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    agentId: 'agent-1',
    storeId: null,
    taskId: 'task-1',
    executionId: 'task-1:execution:run-1',
    toolCallId: 'call-1',
    question: 'May I continue?',
    options: ['Continue', 'Stop'],
    status: 'pending',
    answer: null,
    answeredAt: null,
    answerChannel: null,
    resumeState: 'live',
    checkpointReady: false,
    ...overrides,
  };
}

describe('HarnessCoordinator execution and recovery', () => {
  it('attributes a new user message to its new task before an execution starts', () => {
    const coordinator = new HarnessCoordinator(new InMemoryHarnessStore());
    const old = coordinator.beforePrompt(binding(), 'Old goal');
    coordinator.observe(started());
    coordinator.observe(idle());
    const next = coordinator.beforePrompt(binding(), 'New goal');
    const event = coordinator.observe({
      type: 'user-message',
      at: 11,
      sessionId: 'session-1',
      text: 'New goal',
    });
    expect(next.id).not.toBe(old.id);
    expect(event.taskId).toBe(next.id);
    expect(event.executionId).toBeUndefined();
  });

  it('keeps a parent waiting while an interrupted child still needs continuation', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    const parent = coordinator.prepare(binding(), { title: 'Coordinate', origin: 'owner' });
    coordinator.prepare(binding('child'), {
      title: 'Inspect',
      origin: 'delegated',
      parentTaskId: parent.id,
    });
    coordinator.observe(started('child'));
    coordinator.recover();
    expect(coordinator.finishTask(parent.id, 'succeeded')?.status).toBe('waiting_children');
  });
  it('keeps one business task identity across multiple runtime executions', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    const task = coordinator.prepare(binding(), {
      id: 'task-1',
      title: 'Complete onboarding',
      origin: 'onboarding',
    });

    coordinator.observe(started('session-1', 'run-1', 1));
    coordinator.observe({
      type: 'agent-failed',
      at: 2,
      sessionId: 'session-1',
      runId: 'run-1',
      error: { code: 'PROVIDER_UNAVAILABLE', message: 'temporary provider outage' },
    });
    coordinator.observe(started('session-1', 'run-2', 3));

    const first = store.get('execution', 'task-1:execution:run-1');
    const second = store.get('execution', 'task-1:execution:run-2');
    expect(first).toMatchObject({
      taskId: task.id,
      runtimeRunId: 'run-1',
      attempt: 1,
      status: 'failed',
    });
    expect(second).toMatchObject({
      taskId: task.id,
      runtimeRunId: 'run-2',
      attempt: 2,
      status: 'running',
    });
    expect(store.get('task', task.id)).toMatchObject({
      id: 'task-1',
      status: 'running',
      checkpoint: { attempts: 2 },
    });
    expect(coordinator.context('session-1')).toMatchObject({
      taskId: 'task-1',
      executionId: second?.id,
    });
  });

  it('uses only the latest execution failure when a delegated task is finalized later', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    const task = coordinator.prepare(binding(), {
      id: 'task-delegated-failure',
      title: 'Inspect the catalog',
      origin: 'delegated',
    });

    coordinator.observe(started('session-1', 'run-attempt-1', 1));
    coordinator.observe({
      type: 'message-completed',
      at: 2,
      sessionId: 'session-1',
      runId: 'run-attempt-1',
      role: 'assistant',
      text: 'Partial result from the current attempt',
      stopReason: 'length',
    });
    coordinator.observe({
      type: 'agent-failed',
      at: 3,
      sessionId: 'session-1',
      runId: 'run-attempt-1',
      error: {
        code: 'TRUNCATED_RESPONSE',
        message: 'provider text token=secret',
        details: { raw: 'private' },
      },
    });

    const failure = safeAgentError('TRUNCATED_RESPONSE');
    const finished = coordinator.finishTask(
      task.id,
      'failed',
      'Detailed report containing provider text token=secret',
    );
    const execution = store.get('execution', `${task.id}:execution:run-attempt-1`)!;
    const journal = store.list('journal', { taskId: task.id });
    expect(execution).toMatchObject({ status: 'failed', failure });
    expect(finished).toMatchObject({
      status: 'failed',
      result: failure.message,
      failure,
      checkpoint: { lastAssistantText: 'Partial result from the current attempt' },
    });
    expect(journal.find((entry) => entry.type === 'execution.failed')?.data).toEqual({ failure });
    expect(journal.find((entry) => entry.type === 'task.failed')?.data).toEqual({ failure });
    expect(JSON.stringify({ finished, execution, journal })).not.toContain('token=secret');
    expect(JSON.stringify({ finished, execution, journal })).not.toContain('private');
  });

  it('does not reuse a previous failed attempt when the latest execution succeeded but domain completion failed', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    const task = coordinator.prepare(binding(), {
      id: 'task-onboarding-retry',
      title: 'Verify onboarding',
      origin: 'onboarding',
    });

    coordinator.observe(started('session-1', 'run-attempt-1', 1));
    coordinator.observe({
      type: 'agent-failed',
      at: 2,
      sessionId: 'session-1',
      runId: 'run-attempt-1',
      error: { code: 'PROVIDER_UNAVAILABLE', message: 'temporary provider failure' },
    });
    coordinator.observe(started('session-1', 'run-attempt-2', 3));
    coordinator.observe(idle('session-1', 'run-attempt-2', 4));

    const domainReason = '平台缺少所需商品记录，尚未达到Ready条件。';
    const finished = coordinator.finishTask(task.id, 'failed', domainReason);
    expect(store.get('execution', `${task.id}:execution:run-attempt-1`)).toMatchObject({
      status: 'failed',
      failure: safeAgentError('PROVIDER_UNAVAILABLE'),
    });
    expect(store.get('execution', `${task.id}:execution:run-attempt-2`)?.status).toBe('succeeded');
    expect(finished).toMatchObject({ status: 'failed', result: domainReason });
    expect(finished?.failure).toBeUndefined();
  });

  it('puts a parent into waiting_children while a child remains active', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    const parent = coordinator.prepare(binding(), {
      id: 'parent-1',
      title: 'Coordinate child work',
      origin: 'owner',
    });
    const childBinding = { ...binding('child-session'), agentId: 'child-agent' };
    coordinator.prepare(childBinding, {
      id: 'child-1',
      title: 'Inspect catalog',
      origin: 'delegated',
      parentTaskId: parent.id,
      requestedByAgentId: parent.agentId,
    });

    const settled = coordinator.finishTask(parent.id, 'succeeded', 'Requested work is done.');
    expect(settled).toMatchObject({
      status: 'waiting_children',
      result: 'Requested work is done.',
    });
    expect(store.get('task', parent.id)?.status).toBe('waiting_children');
  });

  it('does not replace a failed execution with a later idle event', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    coordinator.prepare(binding(), { id: 'task-1', title: 'Do work', origin: 'owner' });
    coordinator.observe(started());
    coordinator.observe({
      type: 'agent-failed',
      at: 2,
      sessionId: 'session-1',
      runId: 'run-1',
      error: { code: 'RUNTIME_ERROR', message: 'tool execution crashed' },
    });
    coordinator.observe(idle());

    expect(store.get('execution', 'task-1:execution:run-1')?.status).toBe('failed');
    expect(store.get('task', 'task-1')?.status).toBe('failed');
  });

  it('does not revive a terminal task or apply late events from an older run to a new task', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    const failedTask = coordinator.prepare(binding(), {
      id: 'task-terminal',
      title: 'First goal',
      origin: 'owner',
    });
    coordinator.observe(started('session-1', 'run-old', 1));
    coordinator.observe({
      type: 'agent-failed',
      at: 2,
      sessionId: 'session-1',
      runId: 'run-old',
      error: { code: 'EMPTY_RESPONSE', message: 'No usable answer.' },
    });
    coordinator.observe(started('session-1', 'run-old', 3));
    expect(store.get('task', failedTask.id)?.status).toBe('failed');
    expect(store.get('execution', `${failedTask.id}:execution:run-old`)?.status).toBe('failed');
    expect(
      store
        .list('journal', { taskId: failedTask.id })
        .filter((entry) => entry.type === 'execution.started'),
    ).toHaveLength(1);

    const nextTask = coordinator.beforePrompt(binding(), 'Second goal');
    coordinator.observe(started('session-1', 'run-new', 4));
    coordinator.observe({
      type: 'message-completed',
      at: 5,
      sessionId: 'session-1',
      runId: 'run-old',
      role: 'assistant',
      text: 'Late text from the old run',
    });
    coordinator.observe(idle('session-1', 'run-old', 6));

    const refreshedTask = store.get('task', nextTask.id)!;
    expect(refreshedTask).toMatchObject({
      status: 'running',
      checkpoint: { lastRuntimeRunId: 'run-new' },
    });
    expect(refreshedTask.checkpoint).not.toHaveProperty('lastAssistantText');
    expect(store.get('execution', `${nextTask.id}:execution:run-new`)?.status).toBe('running');
    coordinator.observe(idle('session-1', 'run-new', 7));
    expect(store.get('task', nextTask.id)?.status).toBe('succeeded');
  });

  it('persists the same safe failure on execution, task result and journals without reusing an old assistant answer', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    const task = coordinator.prepare(binding(), {
      id: 'task-failed',
      title: 'Complete the current work',
      origin: 'owner',
    });
    coordinator.checkpoint(task.id, {
      lastAssistantText: 'A previous answer must not stand in for this failure.',
    });
    coordinator.observe(started('session-1', 'run-failed', 1));
    coordinator.observe({
      type: 'agent-failed',
      at: 2,
      sessionId: 'session-1',
      runId: 'run-failed',
      error: {
        code: 'PROVIDER_UNAVAILABLE',
        message: 'private provider payload token=do-not-persist',
        details: { requestId: 'private-request' },
      },
    });

    const failure = safeAgentError('PROVIDER_UNAVAILABLE');
    const savedTask = store.get('task', task.id)!;
    const execution = store.get('execution', `${task.id}:execution:run-failed`)!;
    const journal = store.list('journal', { taskId: task.id });

    expect(savedTask).toMatchObject({ status: 'failed', result: failure.message, failure });
    expect(savedTask.result).not.toContain('previous answer');
    expect(execution).toMatchObject({ status: 'failed', failure });
    expect(journal.find((entry) => entry.type === 'execution.failed')?.data).toEqual({ failure });
    expect(journal.find((entry) => entry.type === 'task.failed')?.data).toEqual({ failure });
    expect(JSON.stringify({ savedTask, execution, journal })).not.toContain(
      'private provider payload',
    );
    expect(JSON.stringify({ savedTask, execution, journal })).not.toContain('private-request');
  });

  it('marks recovered work interrupted, keeps the unfinished invocation unknown, and resumes without replaying it', () => {
    const store = new InMemoryHarnessStore();
    const original = new HarnessCoordinator(store, () => 5);
    original.prepare(binding(), { id: 'task-1', title: 'Make a change', origin: 'owner' });
    original.observe(started());
    const audit: ToolCallAudit = {
      sessionId: 'session-1',
      runId: 'run-1',
      toolName: 'file_write',
      toolCallId: 'call-1',
      args: { path: '/private/plan.txt', content: 'sensitive body' },
      phase: 'before',
    };
    expect(original.beforeTool(audit)).toBeUndefined();

    const recovered = new HarnessCoordinator(store, () => 10);
    expect(recovered.recover()).toBe(1);
    expect(store.get('execution', 'task-1:execution:run-1')?.status).toBe('interrupted');
    expect(store.get('task', 'task-1')?.status).toBe('interrupted');
    const invocation = store
      .list('journal', { taskId: 'task-1' })
      .find((entry) => entry.type === 'tool.started');
    expect(invocation?.data).toMatchObject({
      invocationId: 'call-1',
      toolName: 'file_write',
      contract: {
        id: 'miao.native.file_write',
        contractVersion: 1,
        implementationVersion: 1,
        effects: ['write_file'],
      },
    });
    expect(invocation?.data.argumentsDigest).toBe(
      createHash('sha256').update(JSON.stringify(audit.args)).digest('hex'),
    );
    expect(invocation?.data).not.toHaveProperty('args');
    expect(JSON.stringify(invocation?.data)).not.toContain('sensitive body');
    expect(
      store.list('journal', { taskId: 'task-1' }).some((entry) => entry.type === 'tool.completed'),
    ).toBe(false);
    expect(recovered.currentTask('session-1')).toMatchObject({
      id: 'task-1',
      status: 'interrupted',
    });
    expect(recovered.beforePrompt(binding(), 'Continue')).toMatchObject({
      id: 'task-1',
      status: 'queued',
    });
    expect(recovered.currentTask('session-1')).toMatchObject({ id: 'task-1', status: 'queued' });
    expect(recovered.unresolvedEffects('task-1')).toMatchObject([
      { invocationId: 'call-1', effect: 'unknown' },
    ]);
    expect(
      store.list('journal', { taskId: 'task-1' }).filter((entry) => entry.type === 'tool.started'),
    ).toHaveLength(1);
  });

  it('persists owner waiting and answer transitions on both task and execution', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    coordinator.prepare(binding(), { id: 'task-1', title: 'Wait for owner', origin: 'owner' });
    coordinator.observe(started());

    const pending = ownerRequest();
    store.put(pending, null);
    coordinator.ownerChanged(pending);
    expect(store.get('task', 'task-1')?.status).toBe('waiting_owner');
    expect(store.get('execution', pending.executionId)?.status).toBe('waiting_owner');

    const answered = {
      ...pending,
      revision: 1,
      updatedAt: 5,
      status: 'answered' as const,
      answer: 'Continue',
      answeredAt: 5,
      answerChannel: 'owner_ui',
      resumeState: 'resumed' as const,
    };
    store.put(answered, 0);
    coordinator.ownerChanged(answered);
    expect(store.get('task', 'task-1')?.status).toBe('running');
    expect(store.get('execution', pending.executionId)?.status).toBe('running');
    expect(store.list('journal', { taskId: 'task-1' }).map((entry) => entry.type)).toContain(
      'owner.answered',
    );
  });

  it('stores a digest for beforeTool without storing the arguments', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    coordinator.prepare(binding(), { id: 'task-1', title: 'Record safely', origin: 'owner' });
    coordinator.observe(started());
    const args = { query: 'private query', token: 'secret-value' };
    const audit: ToolCallAudit = {
      sessionId: 'session-1',
      runId: 'run-1',
      toolName: 'file_read',
      toolCallId: 'call-secret',
      args,
      phase: 'before',
    };

    coordinator.beforeTool(audit);
    const entry = store
      .list('journal', { taskId: 'task-1' })
      .find((journal) => journal.type === 'tool.started');
    expect(entry?.data).toMatchObject({
      toolName: 'file_read',
      argumentsDigest: createHash('sha256').update(JSON.stringify(args)).digest('hex'),
      effect: 'read',
    });
    expect(entry?.data).not.toHaveProperty('args');
    expect(JSON.stringify(entry?.data)).not.toContain('secret-value');
  });
});

it('keeps late results attached to their original execution and records unknown rather than successor success', () => {
  const store = new InMemoryHarnessStore();
  const coordinator = new HarnessCoordinator(store, () => 20);
  coordinator.prepare(binding(), { id: 'old-task', title: 'Old work', origin: 'owner' });
  coordinator.observe(started());
  const audit: ToolCallAudit = {
    sessionId: 'session-1',
    runId: 'run-1',
    toolName: 'browser_click',
    toolCallId: 'call',
    args: {},
    phase: 'before',
  };
  expect(coordinator.beforeTool(audit)).toBeUndefined();
  coordinator.cancelTask('old-task');
  coordinator.prepare(binding(), { id: 'new-task', title: 'New work', origin: 'owner' });
  coordinator.observe(started('session-1', 'run-2'));
  coordinator.afterTool({ ...audit, phase: 'after', result: { details: { success: true } } });
  const old = store
    .list('journal', { taskId: 'old-task' })
    .find((entry) => entry.type === 'tool.unknown');
  expect(old?.data).toMatchObject({
    resultStatus: 'unknown',
    late: true,
    businessOutcome: 'unverified',
  });
  expect(
    store.list('journal', { taskId: 'new-task' }).some((entry) => entry.type === 'tool.completed'),
  ).toBe(false);
  expect(coordinator.beforeTool(audit)).toMatchObject({
    block: true,
    reason: expect.stringContaining('stale'),
  });
});

it('does not let a repeated invocation settle an in-flight plugin write or replay it after recovery', () => {
  const store = new InMemoryHarnessStore(),
    coordinator = new HarnessCoordinator(store);
  const task = coordinator.prepare(binding(), {
    id: 'plugin-task',
    title: 'Write',
    origin: 'owner',
  });
  coordinator.observe(started());
  const audit: ToolCallAudit = {
    sessionId: 'session-1',
    runId: 'run-1',
    toolName: 'write_item',
    toolCallId: 'same-call',
    args: { a: 1, b: 2 },
    phase: 'before',
    plugin: {
      pluginId: 'writer',
      pluginVersion: '1',
      implementationHash: null,
      manifestHash: 'a'.repeat(64),
      actionRef: 'write',
      toolSchemaVersion: '1',
      resultSchemaId: 'writer.result',
      resultVersion: 1,
      effectClass: 'write',
    },
  };
  expect(coordinator.beforeTool(audit)).toBeUndefined();
  expect(coordinator.beforeTool(audit)).toMatchObject({
    block: true,
    reason: 'TOOL_INVOCATION_ALREADY_RECORDED',
  });
  coordinator.afterTool({ ...audit, phase: 'after', blocked: true, isError: true });
  coordinator.afterTool({
    ...audit,
    phase: 'after',
    resultStatus: 'returned',
    result: { content: [], details: {} },
    receiptVerified: false,
  });
  expect(
    store.list('journal', { taskId: task.id }).filter((row) => row.type === 'tool.unknown'),
  ).toHaveLength(1);
  expect(coordinator.unresolvedEffects(task.id)).toMatchObject([
    { invocationId: 'same-call', effect: 'unknown' },
  ]);
  coordinator.recover();
  expect(coordinator.beforePrompt(binding(), 'continue')).toMatchObject({
    id: task.id,
    status: 'queued',
  });
  expect(coordinator.unresolvedEffects(task.id)).toMatchObject([
    { invocationId: 'same-call', effect: 'unknown' },
  ]);
});

it('allows a new invocation with the same arguments while the earlier one stays unknown', () => {
  const store = new InMemoryHarnessStore(),
    coordinator = new HarnessCoordinator(store);
  const task = coordinator.prepare(binding(), {
    id: 'plugin-task',
    title: 'Write',
    origin: 'owner',
  });
  coordinator.observe(started());
  const first: ToolCallAudit = {
    sessionId: 'session-1',
    runId: 'run-1',
    toolName: 'write_item',
    toolCallId: 'first-call',
    args: { a: 1, b: 2 },
    phase: 'before',
    plugin: {
      pluginId: 'writer',
      pluginVersion: '1',
      implementationHash: null,
      manifestHash: 'a'.repeat(64),
      actionRef: 'write',
      toolSchemaVersion: '1',
      resultSchemaId: 'writer.result',
      resultVersion: 1,
      effectClass: 'write',
    },
  };
  expect(coordinator.beforeTool(first)).toBeUndefined();
  coordinator.afterTool({
    ...first,
    phase: 'after',
    resultStatus: 'returned',
    result: { content: [], details: {} },
    receiptVerified: false,
  });
  expect(coordinator.unresolvedEffects(task.id)).toMatchObject([
    { invocationId: 'first-call', effect: 'unknown' },
  ]);
  expect(
    coordinator.beforeTool({ ...first, toolCallId: 'second-call', args: { b: 2, a: 1 } }),
  ).toBeUndefined();
});

it('keeps a legacy unclassified call unknown when its completion has no authenticated receipt', () => {
  const store = new InMemoryHarnessStore(),
    coordinator = new HarnessCoordinator(store, () => 10);
  const task = coordinator.prepare(binding(), {
    id: 'legacy-plugin-task',
    title: 'Write',
    origin: 'owner',
  });
  coordinator.observe(started());
  const executionId = coordinator.context('session-1')!.executionId;
  const common = {
    kind: 'journal' as const,
    revision: 0,
    workspaceId: 'workspace-1',
    agentId: 'agent-1',
    sessionId: 'session-1',
    storeId: null,
    taskId: task.id,
    executionId,
  };
  store.put(
    {
      ...common,
      id: 'legacy-start',
      createdAt: 11,
      updatedAt: 11,
      type: 'tool.started',
      data: {
        invocationId: 'legacy-call',
        toolName: 'legacy_plugin_write',
        effect: 'unknown',
        contract: null,
      },
    },
    null,
  );
  store.put(
    {
      ...common,
      id: 'legacy-end',
      createdAt: 12,
      updatedAt: 12,
      type: 'tool.completed',
      data: { invocationId: 'legacy-call', resultReceipt: { valid: true, effect: 'not_applied' } },
    },
    null,
  );
  expect(coordinator.unresolvedEffects(task.id)).toMatchObject([
    { invocationId: 'legacy-call', effect: 'unknown' },
  ]);
  coordinator.recover();
  expect(coordinator.beforePrompt(binding(), 'continue')).toMatchObject({
    id: task.id,
    status: 'queued',
  });
  expect(coordinator.unresolvedEffects(task.id)).toMatchObject([
    { invocationId: 'legacy-call', effect: 'unknown' },
  ]);
});

it('retains a parsed direct-tool receipt in its original execution journal', () => {
  const store = new InMemoryHarnessStore(),
    coordinator = new HarnessCoordinator(store);
  coordinator.beforePrompt(binding(), 'Inspect download');
  coordinator.observe(started());
  const audit: ToolCallAudit = {
    sessionId: 'session-1',
    runId: 'run-1',
    toolName: 'exec',
    toolCallId: 'direct',
    args: { command: 'sleep 1' },
    phase: 'before',
  };
  coordinator.beforeTool(audit);
  const atomicReceipt = {
    id: 'direct',
    status: 'pending',
    effect: 'observed',
    businessOutcome: 'unverified',
  };
  coordinator.afterTool({
    ...audit,
    phase: 'after',
    resultStatus: 'pending',
    result: { ticketId: 'ticket', atomicReceipt },
  });
  expect(
    store.list('journal', { sessionId: 'session-1' }).find((e) => e.type === 'tool.pending')?.data,
  ).toMatchObject({ resultStatus: 'pending', resultReceipt: atomicReceipt });
});

describe('durable child health query budget', () => {
  it('combines get/list/report checks, survives recovery and yields without cancelling the child', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    const parent = coordinator.prepare(binding(), { title: 'Coordinate', origin: 'owner' });
    const child = coordinator.prepare(binding('child'), {
      title: 'Download',
      origin: 'delegated',
      legacyRunId: 'child-legacy',
      parentTaskId: parent.id,
    });
    coordinator.observe(started());
    coordinator.observe(started('child', 'child-run'));
    const audit = (name: string): ToolCallAudit => ({
      sessionId: 'session-1',
      runId: 'run-1',
      toolCallId: name,
      phase: 'before',
      toolName: name,
      args: { runId: 'child-legacy' },
    });
    expect(
      coordinator.beforeTool({
        ...audit('agent_run_read_report'),
        args: { runId: 'old-completed-run' },
      }),
    ).toBeUndefined();
    expect(coordinator.shouldYieldForChildren('session-1')).toBe(false);
    expect(coordinator.beforeTool(audit('agent_run_get'))).toBeUndefined();
    expect(coordinator.shouldYieldForChildren('session-1')).toBe(false);
    expect(coordinator.beforeTool(audit('agent_runs_list'))).toBeUndefined();
    expect(coordinator.shouldYieldForChildren('session-1')).toBe(true);
    expect(coordinator.beforeTool(audit('agent_run_read_report'))).toMatchObject({
      block: true,
      reason: expect.stringContaining('CHILD_WAIT_REQUIRED'),
    });
    coordinator.observe(idle());
    expect(store.get('task', parent.id)?.status).toBe('waiting_children');
    expect(store.get('task', child.id)?.status).toBe('running');
    const restored = new HarnessCoordinator(store);
    restored.recover();
    restored.prepare(binding(), { id: parent.id, title: '', origin: 'owner' });
    expect(restored.shouldYieldForChildren('session-1')).toBe(true);
    expect(store.get('task', parent.id)?.status).toBe('waiting_children');
    restored.resumeTask(child.id);
    restored.finishTask(child.id, 'succeeded', 'Download not completed; evidence only');
    expect(restored.shouldYieldForChildren('session-1')).toBe(false);
    expect(store.get('task', parent.id)?.status).toBe('interrupted');
  });
});

it('rejects retired terminal execution before any task checkpoint protocol is considered', () => {
  const coordinator = new HarnessCoordinator(new InMemoryHarnessStore());
  coordinator.prepare(binding(), { title: 'Files', origin: 'owner' });
  coordinator.observe(started());
  expect(
    coordinator.beforeTool({
      phase: 'before',
      sessionId: 'session-1',
      runId: 'run-1',
      toolName: 'terminal_exec',
      toolCallId: 'old',
      args: { name: 'p', parentId: null },
    }),
  ).toMatchObject({ block: true, reason: expect.stringContaining('TOOL_RETIRED') });
});

const releaseBinding = (sessionId: string): HarnessBinding => ({
  workspaceId: 'workspace-1',
  sessionId,
  agentId: 'agent-1',
  storeId: null,
});

it('releases a waiting parent as interrupted when its last child is cancelled', () => {
  const store = new InMemoryHarnessStore();
  const coordinator = new HarnessCoordinator(store, () => 10);
  const parent = coordinator.prepare(releaseBinding('manager-session'), {
    id: 'parent-1',
    title: 'Summarize the delegated work',
    origin: 'owner',
  });
  const child = coordinator.prepare(releaseBinding('store-session'), {
    id: 'child-1',
    title: 'Inspect the store',
    origin: 'delegated',
    parentTaskId: parent.id,
  });

  expect(
    coordinator.finishTask(parent.id, 'succeeded', 'I still need the child result.'),
  ).toMatchObject({ status: 'waiting_children', result: 'I still need the child result.' });
  coordinator.cancelTask(child.id);

  expect(store.get('task', child.id)?.status).toBe('cancelled');
  expect(store.get('task', parent.id)).toMatchObject({
    status: 'interrupted',
    result: 'I still need the child result.',
  });
  expect(store.list('journal', { taskId: parent.id }).map((entry) => entry.type)).toContain(
    'children.settled',
  );
});

describe('HarnessCoordinator with Main-owned executions', () => {
  // Production: Main's Harness writes the execution row to its own store and
  // attaches its id to the task. The coordinator's store never contains it.
  it('lets tools of a live run attributed to a Main-owned execution proceed', () => {
    const store = new InMemoryHarnessStore();
    const coordinator = new HarnessCoordinator(store);
    coordinator.setExternalExecutionOwnership(true);
    const task = coordinator.prepare(binding(), {
      id: 'task-main',
      title: 'Observe the store',
      origin: 'owner',
      checkpoint: { neutralExecutionId: 'execution-main-1' },
    });
    coordinator.observe(started('session-1', 'run-1', 1));
    const audit: ToolCallAudit = {
      sessionId: 'session-1',
      runId: 'run-1',
      toolName: 'file_read',
      toolCallId: 'call-1',
      args: { target: 'page' },
      phase: 'before',
    };

    expect(store.get('execution', 'execution-main-1')).toBeNull();
    expect(coordinator.beforeTool(audit)).toBeUndefined();
    coordinator.afterTool({
      ...audit,
      phase: 'after',
      result: { content: [{ type: 'text', text: 'ok' }], details: {} },
      isError: false,
    });
    expect(coordinator.context('session-1')).toMatchObject({
      taskId: task.id,
      executionId: 'execution-main-1',
    });
    const outcomes = store.list('journal', { taskId: task.id }).map((entry) => entry.type);
    expect(outcomes).toContain('tool.started');
    expect(outcomes).not.toContain('tool.unknown');
  });

  it('still refuses a tool whose run is not the live run', () => {
    const coordinator = new HarnessCoordinator(new InMemoryHarnessStore());
    coordinator.setExternalExecutionOwnership(true);
    coordinator.prepare(binding(), {
      id: 'task-main-stale',
      title: 'Observe the store',
      origin: 'owner',
      checkpoint: { neutralExecutionId: 'execution-main-2' },
    });
    coordinator.observe(started('session-1', 'run-live', 1));
    expect(
      coordinator.beforeTool({
        sessionId: 'session-1',
        runId: 'run-old',
        toolName: 'file_read',
        toolCallId: 'call-2',
        args: { target: 'page' },
        phase: 'before',
      }),
    ).toEqual({ block: true, reason: 'Tool belongs to a stale execution.' });
  });
});
