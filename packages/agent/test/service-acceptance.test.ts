import { afterEach, expect, it as concurrentIt, vi } from './vitest-compat';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAgentApplication, type AgentApplication } from '../src/server/agent-application';
import { createSqliteAgentPersistence } from '../src/storage/agent-persistence';
import { bindMigrationBackup } from '../src/foundation/storage';
import type { SqliteDatabase } from '../src/foundation/contracts/sqlite';
import type { AgentServiceCaller, AgentServiceRequest } from '../src/contracts/agent-service';
import type { EffectReceipt } from '../src/contracts/capabilities';
import type { PluginCallContext } from '../src/contracts/plugin';
import type { AgentRuntimeOptions } from '../src/runtime/agent-runtime';
import { createAgent } from '../src/agent/agent-factory';
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
} from '../src/model/native';
import { Type } from 'typebox';
import { ContextService } from '../src/context/context-service';
import { AgentServiceClient } from '../src/client/agent-service-client';
import { createInProcessAgentTransport } from '../src/client/local-transport';
import { readAgentServiceEvent } from '../src/client/protocol';
import type { AgentMessage } from '../src/core';

// One module-scoped teardown list: these tests must not overlap under `bun test --concurrent`.
const it = concurrentIt.serial;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(
  plugins: Parameters<typeof createAgentApplication>[0]['plugins'] = [],
  runtimeOptions: Partial<AgentRuntimeOptions> = {},
  authorizeRequest?: Parameters<typeof createAgentApplication>[0]['authorizeRequest'],
) {
  const directory = await mkdtemp(join(tmpdir(), 'miao-service-acceptance-'));
  const path = join(directory, 'agent.sqlite'),
    keyPath = join(directory, 'storage.key');
  await writeFile(keyPath, randomBytes(32), { mode: 0o600 });
  const key = await readFile(keyPath);
  const databases: DatabaseSync[] = [],
    applications: AgentApplication[] = [];
  const open = (slow = false, registeredPlugins = plugins) => {
    const database = new DatabaseSync(path);
    databases.push(database);
    bindMigrationBackup(database as unknown as SqliteDatabase, {
      backup() {
        const backup = join(directory, `backup-${randomUUID()}.sqlite`);
        database.prepare('VACUUM INTO ?').run(backup);
        return backup;
      },
    });
    const persistence = createSqliteAgentPersistence(database as unknown as SqliteDatabase, key);
    const app = createAgentApplication({
      persistence,
      plugins: registeredPlugins,
      authorizeRequest,
      runtime: {
        faux: true,
        fauxOptions: slow ? { tokensPerSecond: 1 } : {},
        env: {},
        includeTestTools: false,
        ...runtimeOptions,
      },
    });
    applications.push(app);
    return { database, persistence, app };
  };
  cleanup.push(async () => {
    for (const app of applications) await app.close();
    for (const db of databases) if (db.isOpen) db.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { ...open(true), open, path };
}
function scriptedToolAgent(
  name: string,
  repeat = false,
): NonNullable<AgentRuntimeOptions['createAgent']> {
  return (options) => {
    let requests = 0;
    return createAgent({
      ...options,
      streamFn: () => {
        const index = requests++;
        const message =
          index === 0 || (repeat && index === 1)
            ? fauxAssistantMessage(
                fauxToolCall(name, {}, { id: index === 0 ? 'plugin-call' : 'plugin-retry' }),
                { stopReason: 'toolUse' },
              )
            : fauxAssistantMessage('done');
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        stream.push({
          type: 'done',
          reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
          message,
        });
        return stream;
      },
    });
  };
}

it('reads a large raw transcript through the service after a real SQLite and process restart', async () => {
  const f = await fixture();
  const p = await parent(f.app);
  await f.app.close();
  const history: AgentMessage[] = Array.from({ length: 5000 }, (_, index) => ({
    role: 'user' as const,
    content: `synthetic-message-${index} ${'x'.repeat(2048)}`,
    timestamp: index,
  }));
  history[127] = {
    role: 'toolResult',
    toolCallId: 'call-127',
    toolName: 'read',
    content: [{ type: 'text', text: 'synthetic tool result' }],
    details: { receipt: 'receipt-127' },
    isError: false,
    timestamp: 127,
  } as AgentMessage;
  await f.persistence.sessions.saveTranscript({
    sessionId: p.target.sessionId,
    messages: history,
    updatedAt: 100,
  });
  f.database.close();

  const reopened = f.open(false);
  const next = wire(reopened.app, (await reopened.app.start()).generation);
  const load = vi.spyOn(reopened.persistence.sessions, 'loadTranscript');
  const first = await next.query('session.transcript', { target: p.target, from: 120, limit: 20 });
  expect(first).toMatchObject({ start: 120, total: 5000, messages: history.slice(120, 140) });
  expect(load).not.toHaveBeenCalled();
  reopened.database
    .prepare('DELETE FROM agent_transcript_pages WHERE session_id=? AND start=?')
    .run(p.target.sessionId, 64);
  const fallback = await next.query('session.transcript', {
    target: p.target,
    from: 120,
    limit: 20,
  });
  expect(fallback).toMatchObject({ start: 120, total: 5000, messages: history.slice(120, 140) });
  expect(load).toHaveBeenCalledTimes(1);
  const rebuilt = await next.query('session.transcript', {
    target: p.target,
    from: 120,
    limit: 20,
  });
  expect(rebuilt).toMatchObject({ start: 120, total: 5000, messages: history.slice(120, 140) });
  expect(load).toHaveBeenCalledTimes(1);
  await reopened.app.close();
  reopened.database.close();

  const worker = fileURLToPath(new URL('./fixtures/transcript-page-worker.ts', import.meta.url));
  const child = spawnSync(process.execPath, ['run', worker, f.path, JSON.stringify(p.target)], {
    encoding: 'utf8',
    timeout: 30000,
  });
  expect({ status: child.status, stderr: child.stderr }).toMatchObject({ status: 0 });
  const after = JSON.parse(child.stdout);
  expect(after).toMatchObject({ start: 120, total: 5000, messages: history.slice(120, 140) });
  expect(after.messages[7]).toMatchObject({
    toolCallId: 'call-127',
    details: { receipt: 'receipt-127' },
  });
});

it('publishes a model presentation through the public Session result API and restores it', async () => {
  const f = await fixture([], {
    includeControlTools: true,
    createAgent: (options) => {
      let calls = 0;
      return createAgent({
        ...options,
        streamFn: () => {
          const index = calls++;
          const message =
            index === 0
              ? fauxAssistantMessage(
                  fauxToolCall(
                    'present_result',
                    {
                      title: 'Result',
                      summary: 'A result',
                      html: '<p>hello</p>',
                      sources: [{ name: 'data.txt', mediaType: 'text/plain', content: 'evidence' }],
                    },
                    { id: 'result-call' },
                  ),
                  { stopReason: 'toolUse' },
                )
              : fauxAssistantMessage('done');
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          stream.push({
            type: 'done',
            reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
            message,
          });
          return stream;
        },
      });
    },
  });
  const p = await parent(f.app);
  const events: unknown[] = [];
  const stop = f.app.service.subscribe(
    { generation: p.generation, sessionId: p.target.sessionId },
    (event) => {
      if (event.name === 'activity.event' && event.payload.event.type === 'inline-result-published')
        events.push(readAgentServiceEvent(event));
    },
  );
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'Show a result' },
    'present-input',
  );
  let entries: any[] = [];
  await vi.waitFor(async () => {
    entries = (await p.query('session.results', { target: p.target })).results;
    expect(entries).toHaveLength(1);
  });
  expect(events).toHaveLength(1);
  const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0]!;
  const execution = f.persistence.harness.list('execution', { taskId: task.id })[0]!;
  const target = { ...p.target, taskId: task.id, executionId: execution.id };
  expect((await p.query('execution.invocations', { target })).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        invocationId: 'result-call',
        state: 'unknown',
        effectClass: 'write',
      }),
    ]),
  );
  const id = entries[0].result.id;
  expect(await p.query('result.document', { target: p.target, id, revision: 1 })).toMatchObject({
    title: 'Result',
    html: '<p>hello</p>',
  });
  expect(
    await p.query('result.source', { target: p.target, id, revision: 1, sourceId: 'data-txt-1' }),
  ).toMatchObject({ content: 'evidence' });
  stop();
  expect(
    await p.call(
      'service.close',
      { mode: 'drain', reason: 'presentation check' },
      'close-presentation',
    ),
  ).toMatchObject({ unresolvedEffects: [] });
  await f.app.close();
  const reopened = f.open(false);
  const next = await reopened.app.start();
  const client = wire(reopened.app, next.generation);
  expect((await client.query('session.results', { target: p.target })).results[0].result.id).toBe(
    id,
  );
  expect(
    await client.query('result.document', { target: p.target, id, revision: 1 }),
  ).toMatchObject({ title: 'Result' });
  expect((await client.query('execution.invocations', { target })).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        invocationId: 'result-call',
        state: 'unknown',
        effectClass: 'write',
      }),
    ]),
  );
});
function pluginReceipt(context: PluginCallContext): EffectReceipt {
  return {
    id: context.callId,
    tool: context.tool!.name,
    schemaId: context.tool!.resultSchemaId,
    resultVersion: context.tool!.resultVersion,
    status: 'returned',
    effect: 'committed',
    valid: true,
    issues: [],
    dataDigest: 'a'.repeat(64),
    businessOutcome: 'unverified',
  };
}
function wire(app: AgentApplication, generation: string) {
  const response = (name: string, payload: unknown = {}, id = randomUUID(), kind = 'command') =>
    app.service.handle({
      protocol: 1,
      kind,
      name,
      requestId: id,
      generation,
      payload,
    } as AgentServiceRequest);
  const call = async (
    name: string,
    payload: unknown = {},
    id?: string,
    kind = 'command',
  ): Promise<any> => {
    const result = await response(name, payload, id, kind);
    if (!result.ok)
      throw Object.assign(new Error(result.error.message), { code: result.error.code });
    return result.result;
  };
  return {
    response,
    call,
    query: (name: string, payload: unknown = {}) => call(name, payload, undefined, 'query'),
  };
}
async function parent(app: AgentApplication) {
  const status = await app.start(),
    client = wire(app, status.generation);
  const { identity } = await client.call('identity.create', {
    workspaceId: 'acceptance',
    parentAgentId: null,
    name: 'Owner',
  });
  const { session } = await client.call('session.create', {
    workspaceId: 'acceptance',
    agentId: identity.agentId,
  });
  const target = {
    workspaceId: session.workspaceId,
    agentId: session.agentId,
    sessionId: session.sessionId,
  };
  return { ...client, target, generation: status.generation };
}

it('projects Session binding and recovers a Host-approved legacy migration from SQLite', async () => {
  const f = await fixture();
  const p = await parent(f.app);
  const host = new AgentServiceClient(
    createInProcessAgentTransport(
      f.app.bindAuthenticatedCaller({ kind: 'host', hostId: 'test', label: 'Host' }),
    ),
    { generation: p.generation },
  );
  try {
    await p.call(
      'input.send',
      { target: p.target, mode: 'queue', text: 'running' },
      'start-legacy',
    );
    const exact = await p.call(
      'input.send',
      { target: p.target, mode: 'queue', text: 'old owner', requireExactSession: true },
      'legacy-owner',
    );
    const movable = await p.call(
      'input.send',
      { target: p.target, mode: 'queue', text: 'new owner', requireExactTarget: true },
      'current-owner',
    );
    const client = new AgentServiceClient(createInProcessAgentTransport(f.app.service), {
      generation: p.generation,
    });
    let state = await client.query('input.get', { target: p.target }, 'read-binding');
    expect(state.pending.find((item) => item.inputId === exact.inputId)).toMatchObject({
      sessionBound: true,
    });
    expect(state.pending.find((item) => item.inputId === movable.inputId)).toMatchObject({
      sessionBound: false,
    });
    const next = (
      await p.call('session.create', {
        workspaceId: p.target.workspaceId,
        agentId: p.target.agentId,
      })
    ).session;
    const target = {
      workspaceId: next.workspaceId,
      agentId: next.agentId,
      sessionId: next.sessionId,
    };
    const targetState = await p.query('input.get', { target });
    const transfer = {
      source: p.target,
      target,
      expectedSourceRevision: state.revision,
      expectedTargetRevision: targetState.revision,
      stopActive: true,
      migrationId: 'legacy-migration',
      releaseSessionBindings: [{ inputId: exact.inputId, requestId: 'legacy-owner' }],
    };
    expect(await p.response('input.transfer', transfer, 'not-host')).toMatchObject({
      ok: false,
      error: { code: 'HOST_AUTHORIZATION_REQUIRED' },
    });
    state = await client.query('input.get', { target: p.target }, 'read-after-refusal');
    const targetBefore = await p.query('input.get', { target });
    const request = {
      ...transfer,
      expectedSourceRevision: state.revision,
      expectedTargetRevision: targetBefore.revision,
    };
    const settle = vi.spyOn(f.persistence.requests, 'settle').mockImplementation(() => {
      throw new Error('lost acknowledgement');
    });
    try {
      await expect(
        host.command('input.transfer', request, 'legacy-transfer'),
      ).rejects.toMatchObject({ outcomeUnknown: false, remote: { effect: 'unknown' } });
    } finally {
      settle.mockRestore();
    }
    const saved = await p.query('request.get', {
      requestId: 'legacy-transfer',
      originalGeneration: p.generation,
    });
    expect(saved).toMatchObject({
      status: 'confirmed',
      response: {
        ok: true,
        result: {
          inputs: [
            {
              inputId: exact.inputId,
              originalRequestId: 'legacy-owner',
              releasedSessionBinding: true,
              deliveryState: 'pending',
            },
            {
              inputId: movable.inputId,
              originalRequestId: 'current-owner',
              deliveryState: 'pending',
            },
          ],
        },
      },
    });
    const redirected = await p.response(
      'input.send',
      { target: p.target, mode: 'queue', text: 'stale', requireExactTarget: true },
      'stale-owner',
    );
    expect(redirected).toMatchObject({
      ok: false,
      error: { code: 'AGENT_INPUT_TARGET_REDIRECTED', effect: 'not_applied' },
    });
    await f.app.close();
    f.database.close();
    const reopened = f.open(),
      status = await reopened.app.start(),
      q = wire(reopened.app, status.generation);
    const recovered = await q.query('request.get', {
      requestId: 'legacy-transfer',
      originalGeneration: p.generation,
    });
    expect(recovered).toMatchObject({
      status: 'confirmed',
      response: {
        ok: true,
        result: {
          inputs: [
            { inputId: exact.inputId, releasedSessionBinding: true },
            { inputId: movable.inputId },
          ],
        },
      },
    });
    const after = await q.query('input.get', { target });
    expect(after.pending.map((item: { inputId: string }) => item.inputId)).toEqual([
      exact.inputId,
      movable.inputId,
    ]);
    expect(
      after.pending.every((item: { sessionBound: boolean }) => item.sessionBound === false),
    ).toBe(true);
    client.dispose();
  } finally {
    host.dispose();
  }
});

it('automatically opens the next queued turn after the active model stream fails', async () => {
  let calls = 0;
  let firstStream: ReturnType<typeof createAssistantMessageEventStream> | undefined;
  const f = await fixture([], {
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: () => {
          const stream = createAssistantMessageEventStream();
          if (calls++ === 0) {
            firstStream = stream;
            const partial = fauxAssistantMessage('unfinished');
            stream.push({ type: 'start', partial });
          } else {
            const complete = fauxAssistantMessage('Second message handled.');
            stream.push({ type: 'start', partial: complete });
            stream.push({ type: 'done', reason: 'stop', message: complete });
          }
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  await p.call('input.send', { target: p.target, mode: 'queue', text: 'first' }, 'first');
  await vi.waitFor(() => expect(firstStream).toBeDefined());
  const next = await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'second' },
    'second',
  );
  expect(next.applied).toBe('queue');
  const failed = {
    ...fauxAssistantMessage('unfinished'),
    stopReason: 'error' as const,
    errorMessage: 'interrupted stream',
  };
  firstStream!.push({ type: 'error', reason: 'error', error: failed });
  await vi.waitFor(async () => {
    expect(calls).toBe(2);
    const transcript = await p.query('session.transcript', { target: p.target, limit: 100 });
    expect(
      transcript.messages.filter((message: any) => message.miaoInputId === next.inputId),
    ).toHaveLength(1);
  });
});

it('stops the active Task and automatically opens its queued successor without waiting for that successor', async () => {
  let calls = 0;
  const f = await fixture([], {
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      summarize: async () => 'Earlier work remains in progress.',
    },
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, _context, request) => {
          const stream = createAssistantMessageEventStream();
          const message = fauxAssistantMessage(calls++ === 0 ? 'first' : 'second');
          stream.push({ type: 'start', partial: message });
          if (calls === 1) {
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
          } else stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  await p.call('input.send', { target: p.target, mode: 'queue', text: 'first' }, 'stop-first');
  await vi.waitFor(() => expect(calls).toBe(1));
  const next = await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'second' },
    'stop-next',
  );
  const tasks = await p.query('task.list', { target: p.target });
  const active = tasks.items.find((task: any) => task.status === 'running');
  expect(active).toBeDefined();
  const receipt = await p.call(
    'task.stop',
    {
      target: {
        ...p.target,
        taskId: active.taskId,
        executionId: active.executionId,
        expectedRevision: active.revision,
      },
      reason: 'stop first turn',
    },
    'stop-active',
  );
  expect(receipt.drained).toBe(true);
  await vi.waitFor(async () => {
    expect(calls).toBe(2);
    const transcript = await p.query('session.transcript', { target: p.target, limit: 100 });
    expect(
      transcript.messages.filter((message: any) => message.miaoInputId === next.inputId),
    ).toHaveLength(1);
  });
});

it('retains an unconfirmed input when transcript persistence fails before the model sees it', async () => {
  let calls = 0;
  const seenUserText: string[] = [];
  const f = await fixture([], {
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, context) => {
          for (const message of context.messages) {
            if (message.role === 'user')
              seenUserText.push(
                typeof message.content === 'string'
                  ? message.content
                  : message.content
                      .filter((part) => part.type === 'text')
                      .map((part) => part.text)
                      .join(''),
              );
          }
          calls++;
          const stream = createAssistantMessageEventStream();
          const message = fauxAssistantMessage('unexpected');
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  const save = vi
    .spyOn(f.persistence.sessions, 'saveTranscript')
    .mockRejectedValue(new Error('storage unavailable'));
  const response = await p.response(
    'input.send',
    { target: p.target, mode: 'queue', text: 'first' },
    'storage-first',
  );
  expect(response.ok).toBe(false);
  expect(calls).toBe(0);
  save.mockRestore();
  const firstState = await p.query('input.get', { target: p.target });
  const retainedIds = [
    ...firstState.recovery.dispatchInputIds,
    ...firstState.recovery.quarantinedInputIds,
  ];
  expect(retainedIds).toHaveLength(1);
  await p.call('input.send', { target: p.target, mode: 'queue', text: 'second' }, 'storage-second');
  await vi.waitFor(() => expect(calls).toBe(1));
  const state = await p.query('input.get', { target: p.target });
  expect(state.recovery.quarantinedInputIds).toEqual(retainedIds);
  expect(state.recovery.quarantinedInputs[0]).toMatchObject({
    text: 'first',
    reason: 'dispatch_unconfirmed',
  });
  expect(seenUserText).toContain('second');
  expect(seenUserText).not.toContain('first');
});

it('continues a session through the public input queue after a failed partial tool stream', async () => {
  let calls = 0;
  const f = await fixture([], {
    includeControlTools: true,
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: () => {
          const message =
            calls++ === 0
              ? {
                  ...fauxAssistantMessage(
                    fauxToolCall('present_result', {}, { id: 'partial-result' }),
                  ),
                  stopReason: 'error' as const,
                  errorMessage: 'network stream interrupted',
                }
              : fauxAssistantMessage('Continued successfully.');
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          if (message.stopReason === 'error')
            stream.push({ type: 'error', reason: 'error', error: message });
          else stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'Create a result.' },
    'partial-first',
  );
  await vi.waitFor(() =>
    expect(
      f.persistence.harness
        .list('task', { sessionId: p.target.sessionId })
        .some((task) => task.status === 'failed'),
    ).toBe(true),
  );
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'Continue.' },
    'partial-next',
  );
  await vi.waitFor(() =>
    expect(
      f.persistence.harness
        .list('task', { sessionId: p.target.sessionId })
        .some((task) => task.status === 'succeeded'),
    ).toBe(true),
  );
  const transcript = await p.query('session.transcript', { target: p.target, limit: 100 });
  expect(transcript.messages).toEqual(
    expect.arrayContaining([expect.objectContaining({ role: 'assistant', stopReason: 'stop' })]),
  );
  expect(calls).toBe(2);
});

it('opens admission only after startup and durably binds identity and Session', async () => {
  const { app, persistence } = await fixture();
  await expect(app.ready()).rejects.toMatchObject({ code: 'SERVICE_NOT_STARTED' });
  const p = await parent(app);
  expect(await app.ready()).toMatchObject({
    state: 'ready',
    admissionOpen: true,
    recoveryCompleted: true,
  });
  expect(await persistence.identities.get(p.target.agentId)).toMatchObject({
    workspaceId: 'acceptance',
  });
  expect(await p.query('session.get', { target: p.target })).toMatchObject(p.target);
  await expect(
    p.query('session.get', { target: { ...p.target, agentId: 'wrong-agent' } }),
  ).rejects.toMatchObject({ code: 'SESSION_BINDING_MISMATCH' });
});

it('selects an exact Session model once, preserves its budget, and recovers it after reopen', async () => {
  const f = await fixture([], { fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] } }),
    p = await parent(f.app);
  const before = await p.query('session.get', { target: p.target });
  const model = {
    providerId: 'faux',
    modelId: 'faux-2',
    thinkingLevel: 'high' as const,
    maxOutputTokens: 321,
  };
  const payload = { target: p.target, expectedRevision: before.revision, model };
  expect(
    await p.response(
      'session.model.select',
      { ...payload, model: { ...model, api: 'wrong-transport' } },
      'wrong-transport',
    ),
  ).toMatchObject({ ok: false, error: { code: 'MODEL_ROUTE_MISMATCH' } });
  const agentCaller = f.app.bindAuthenticatedCaller({
    kind: 'agent',
    agentId: p.target.agentId,
    sessionId: p.target.sessionId,
  });
  const forbidden = await agentCaller.handle({
    protocol: 1,
    kind: 'command',
    name: 'session.model.select',
    requestId: 'agent-model',
    generation: p.generation,
    payload,
  });
  expect(forbidden).toMatchObject({ ok: false, error: { code: 'AGENT_MODEL_CHANGE_FORBIDDEN' } });
  const changed = await p.call('session.model.select', payload, 'select-model');
  expect(changed).toMatchObject({
    durable: true,
    session: { ...p.target, model, revision: before.revision + 1 },
  });
  expect(await p.call('session.model.select', payload, 'select-model')).toEqual(changed);
  expect(
    await p.response(
      'session.model.select',
      { ...payload, model: { ...model, thinkingLevel: 'low' } },
      'select-model',
    ),
  ).toMatchObject({ ok: false, error: { code: 'REQUEST_ID_CONFLICT' } });
  expect(await p.response('session.model.select', payload, 'stale-model')).toMatchObject({
    ok: false,
    error: { code: 'SESSION_REVISION_CONFLICT' },
  });
  expect(
    await p.response(
      'session.model.select',
      { ...payload, target: { ...p.target, workspaceId: 'other' } },
      'wrong-model',
    ),
  ).toMatchObject({ ok: false, error: { code: 'SESSION_BINDING_MISMATCH' } });
  const next = await p.call(
    'session.model.select',
    {
      target: p.target,
      expectedRevision: changed.session.revision,
      model: { ...model, thinkingLevel: 'low' },
    },
    'change-thinking',
  );
  expect(next.session).toMatchObject({ model: { ...model, thinkingLevel: 'low' } });
  await f.app.close();
  f.database.close();
  const reopened = f.open(false),
    status = await reopened.app.start(),
    q = wire(reopened.app, status.generation);
  expect(await q.query('session.get', { target: p.target })).toMatchObject({
    ...p.target,
    model: { ...model, thinkingLevel: 'low' },
    loaded: false,
  });
});

it('selects an available model on an unloaded Session whose prior provider is unavailable', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const providers = [
    {
      id: 'temporary',
      name: 'Temporary',
      baseUrl: 'https://fixture.invalid/v1',
      apiFormat: 'openai-completions' as const,
      enabled: true,
      apiKey: 'fixture',
    },
  ];
  const models = [
    {
      providerId: 'temporary',
      modelId: 'removed-model',
      displayName: 'Temporary',
      api: 'openai-completions' as const,
      contextWindow: 10_000,
      maxOutputTokens: 500,
      input: ['text' as const],
      output: ['text' as const],
      capabilities: ['chat' as const],
      reasoning: false,
      thinking: 'off' as const,
      pricePerMillion: { input: 0, output: 0 },
      enabled: true,
      overridden: false,
    },
  ];
  f.app.updateModelCatalog(providers, models);
  const { session } = await p.call(
    'session.create',
    {
      workspaceId: p.target.workspaceId,
      agentId: p.target.agentId,
      model: { providerId: 'temporary', modelId: 'removed-model', api: 'openai-completions' },
    },
    'temporary-session',
  );
  const target = {
    workspaceId: session.workspaceId,
    agentId: session.agentId,
    sessionId: session.sessionId,
  };
  await f.app.close();
  f.database.close();
  const reopened = f.open(false),
    status = await reopened.app.start(),
    q = wire(reopened.app, status.generation);
  const saved = await q.query('session.get', { target });
  expect(saved).toMatchObject({
    loaded: false,
    model: { providerId: 'temporary', api: 'openai-completions' },
  });
  const changed = await q.call(
    'session.model.select',
    {
      target,
      expectedRevision: saved.revision,
      model: { providerId: 'faux', modelId: 'faux-1', api: 'faux', thinkingLevel: 'off' },
    },
    'recover-model',
  );
  expect(changed.session).toMatchObject({
    ...target,
    loaded: false,
    model: { providerId: 'faux', modelId: 'faux-1' },
  });
  await q.call(
    'input.send',
    { target, mode: 'queue', text: 'Continue this Session.' },
    'recover-input',
  );
  await vi.waitFor(async () =>
    expect((await q.query('task.list', { target })).items[0]?.status).toBe('succeeded'),
  );
});

it('sends the selected model, thinking level and output budget on the next turn', async () => {
  let observed: { model: string; reasoning: unknown; maxTokens: unknown } | undefined;
  const f = await fixture([], {
    fauxOptions: {
      models: [{ id: 'faux-1' }, { id: 'faux-2', contextWindow: 1_000_000, maxTokens: 256_000 }],
    },
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (model, _context, streamOptions) => {
          observed = {
            model: model.id,
            reasoning: streamOptions?.reasoning,
            maxTokens: streamOptions?.maxTokens,
          };
          const message = {
            ...fauxAssistantMessage('Done.'),
            model: model.id,
            provider: model.provider,
            api: model.api,
          };
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  const p = await parent(f.app),
    before = await p.query('session.get', { target: p.target });
  await p.call(
    'session.model.select',
    {
      target: p.target,
      expectedRevision: before.revision,
      model: {
        providerId: 'faux',
        modelId: 'faux-2',
        thinkingLevel: 'high',
        maxOutputTokens: 256_000,
      },
    },
    'select-route',
  );
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'Run selected model.' },
    'route-input',
  );
  await vi.waitFor(() =>
    expect(observed).toEqual({ model: 'faux-2', reasoning: 'high', maxTokens: 256_000 }),
  );
});

it('rechecks image capability after switching the Session model', async () => {
  const f = await fixture([], {
    fauxOptions: {
      models: [
        { id: 'faux-1', input: ['text', 'image'] },
        { id: 'text-only', input: ['text'] },
      ],
    },
  });
  const p = await parent(f.app),
    before = await p.query('session.get', { target: p.target });
  await p.call(
    'session.model.select',
    {
      target: p.target,
      expectedRevision: before.revision,
      model: { providerId: 'faux', modelId: 'text-only' },
    },
    'select-text-only',
  );
  expect(
    await p.response(
      'input.send',
      {
        target: p.target,
        mode: 'queue',
        text: 'Look.',
        images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }],
      },
      'text-only-image',
    ),
  ).toMatchObject({ ok: false, error: { code: 'MODEL_IMAGE_UNSUPPORTED' } });
});

it('refuses a model switch during a run and preserves queued input', async () => {
  let entered!: () => void,
    release!: () => void,
    calls = 0;
  const started = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const f = await fixture([], {
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: () => {
          const stream = createAssistantMessageEventStream(),
            message = fauxAssistantMessage('Finished.');
          stream.push({ type: 'start', partial: message });
          if (calls++ === 0) {
            entered();
            void gate.then(() => stream.push({ type: 'done', reason: 'stop', message }));
          } else stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  cleanup.push(async () => release());
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'Active work', mode: 'queue' },
    'model-active',
  );
  await started;
  const pending = await p.call(
    'input.send',
    { target: p.target, text: 'Keep this queued.', mode: 'queue' },
    'model-pending',
  );
  const session = await p.query('session.get', { target: p.target });
  expect(
    await p.response(
      'session.model.select',
      {
        target: p.target,
        expectedRevision: session.revision,
        model: { providerId: 'faux', modelId: 'faux-1', thinkingLevel: 'high' },
      },
      'busy-model',
    ),
  ).toMatchObject({ ok: false, error: { code: 'AGENT_BUSY' } });
  expect((await p.query('input.get', { target: p.target })).pending).toContainEqual(
    expect.objectContaining({ inputId: pending.inputId }),
  );
  release();
  await vi.waitFor(async () =>
    expect(
      (await p.query('session.transcript', { target: p.target })).messages.some(
        (message: any) =>
          typeof message.content === 'string' && message.content === 'Keep this queued.',
      ),
    ).toBe(true),
  );
});

it('serializes competing model selections and does not replay an unconfirmed write after reopen', async () => {
  const f = await fixture([], { fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] } }),
    p = await parent(f.app);
  const before = await p.query('session.get', { target: p.target });
  const choose = (thinkingLevel: 'low' | 'high') => ({
    target: p.target,
    expectedRevision: before.revision,
    model: { providerId: 'faux', modelId: 'faux-2', thinkingLevel },
  });
  const outcomes = await Promise.all([
    p.response('session.model.select', choose('low'), 'parallel-low'),
    p.response('session.model.select', choose('high'), 'parallel-high'),
  ]);
  expect(outcomes.filter((result: any) => result.ok)).toHaveLength(1);
  expect(outcomes.filter((result: any) => !result.ok)).toMatchObject([
    { error: { code: 'SESSION_REVISION_CONFLICT' } },
  ]);
  const current = await p.query('session.get', { target: p.target });
  const selected = {
    target: p.target,
    expectedRevision: current.revision,
    model: { providerId: 'faux', modelId: 'faux-1', thinkingLevel: 'medium' },
  };
  const settle = vi.spyOn(f.persistence.requests, 'settle').mockImplementation(() => {
    throw new Error('lost receipt');
  });
  expect(await p.response('session.model.select', selected, 'lost-model-receipt')).toMatchObject({
    ok: false,
    error: { effect: 'unknown' },
  });
  settle.mockRestore();
  await f.app.close();
  f.database.close();
  const reopened = f.open(false),
    status = await reopened.app.start(),
    q = wire(reopened.app, status.generation);
  expect(await q.query('session.get', { target: p.target })).toMatchObject({
    model: selected.model,
  });
  expect(
    await q.query('request.get', {
      requestId: 'lost-model-receipt',
      originalGeneration: p.generation,
    }),
  ).toMatchObject({ status: 'pending', response: null });
  expect(await q.response('session.model.select', selected, 'do-not-replay-model')).toMatchObject({
    ok: false,
    error: { code: 'SESSION_REVISION_CONFLICT' },
  });
});

it('adopts a Host model catalog update for the next Session without exposing credentials', async () => {
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          id: 'fixture',
          model: 'new-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Updated.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  );
  const f = await fixture([], { fetch }),
    p = await parent(f.app);
  const providers = [
    {
      id: 'new-provider',
      name: 'Fixture',
      baseUrl: 'https://fixture.invalid/v1',
      apiFormat: 'openai-completions' as const,
      enabled: true,
      apiKey: 'fixture-key',
    },
  ];
  const models = [
    {
      providerId: 'new-provider',
      modelId: 'new-model',
      displayName: 'New model',
      api: 'openai-completions' as const,
      contextWindow: 10_000,
      maxOutputTokens: 500,
      input: ['text' as const],
      output: ['text' as const],
      capabilities: ['chat' as const],
      reasoning: false,
      thinking: 'off' as const,
      pricePerMillion: { input: 0, output: 0 },
      enabled: true,
      overridden: false,
    },
  ];
  f.app.updateModelCatalog(providers, models);
  const { session } = await p.call(
    'session.create',
    {
      workspaceId: p.target.workspaceId,
      agentId: p.target.agentId,
      model: { providerId: 'new-provider', modelId: 'new-model' },
    },
    'updated-session',
  );
  const target = {
    workspaceId: session.workspaceId,
    agentId: session.agentId,
    sessionId: session.sessionId,
  };
  await p.call(
    'input.send',
    { target, text: 'Use the updated model.', mode: 'queue' },
    'updated-input',
  );
  await vi.waitFor(async () =>
    expect((await p.query('task.list', { target })).items[0]?.status).toBe('succeeded'),
  );
  expect(fetch).toHaveBeenCalled();
  expect(JSON.stringify(await p.query('session.get', { target }))).not.toContain('fixture-key');
  await f.app.close();
  expect(() => f.app.updateModelCatalog(providers, models)).toThrow('Agent service is not ready');
});

it('does not replace provider routes while a model run is active', async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = await fixture([], {
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: () => {
          const stream = createAssistantMessageEventStream(),
            message = fauxAssistantMessage('Finished.');
          stream.push({ type: 'start', partial: message });
          entered();
          void gate.then(() => stream.push({ type: 'done', reason: 'stop', message }));
          return stream;
        },
      }),
  });
  cleanup.push(async () => release());
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'Active task', mode: 'queue' },
    'active-catalog',
  );
  await started;
  expect(() => f.app.updateModelCatalog([], [])).toThrow(
    'Model settings cannot be applied while Agent runs are active',
  );
  release();
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  expect(() => f.app.updateModelCatalog([], [])).not.toThrow();
});

it('publishes scoped live activity in order and confines an Agent subscription to its Session', async () => {
  const f = await fixture();
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  const other = await p.call('session.create', {
    workspaceId: p.target.workspaceId,
    agentId: p.target.agentId,
  });
  const own: any[] = [],
    foreign: any[] = [];
  const agent = opened.app.bindAuthenticatedCaller({
    kind: 'agent',
    agentId: p.target.agentId,
    sessionId: p.target.sessionId,
  });
  expect(() =>
    agent.subscribe({ generation: p.generation, sessionId: other.session.sessionId }, () => {}),
  ).toThrow('authenticated Agent Session');
  const stop = agent.subscribe({ generation: p.generation }, (event) => {
    if (event.name === 'activity.event') own.push(event);
  });
  const stopForeign = opened.app.service.subscribe(
    { generation: p.generation, sessionId: other.session.sessionId },
    (event) => {
      if (event.name === 'activity.event') foreign.push(event);
    },
  );
  await p.call(
    'input.send',
    { target: p.target, text: 'Live response', mode: 'queue' },
    'live-own',
  );
  await vi.waitFor(() =>
    expect(own.some((event) => event.payload.event.type === 'message-completed')).toBe(true),
  );
  expect(own.map((event) => event.payload.event.type)).toContain('agent-started');
  expect(own.map((event) => event.payload.event.type)).toContain('text-delta');
  expect(
    own.every(
      (event) =>
        event.payload.sessionId === p.target.sessionId &&
        event.payload.agentId === p.target.agentId,
    ),
  ).toBe(true);
  expect(own.map((event) => event.sequence)).toEqual(
    [...own.map((event) => event.sequence)].sort((a, b) => a - b),
  );
  expect(foreign).toHaveLength(0);
  stop();
  stopForeign();
});

it('passes a plugin image into the next native model request as image content', async () => {
  let seen: unknown;
  let requests = 0;
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'picture',
      version: '1',
      tools: [
        {
          name: 'look',
          description: 'Look at an image.',
          parameters: Type.Object({}),
          actionRef: 'look',
          schemaVersion: '1',
          effect: 'read' as const,
        },
      ],
    },
    bindings: {
      actions: {
        look: async () => ({
          content: [
            { type: 'text' as const, text: 'The image follows.' },
            { type: 'image' as const, mimeType: 'image/png', data: 'aW1hZ2U=' },
          ],
          details: { value: { kind: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' } },
        }),
      },
    },
  };
  const f = await fixture([plugin], {
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, context) => {
          const message =
            requests++ === 0
              ? fauxAssistantMessage(fauxToolCall('look', {}, { id: 'picture-call' }), {
                  stopReason: 'toolUse',
                })
              : fauxAssistantMessage('Viewed.');
          if (requests === 2)
            seen = context.messages.find(
              (item) => item.role === 'toolResult' && item.toolCallId === 'picture-call',
            );
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          stream.push({
            type: 'done',
            reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
            message,
          });
          return stream;
        },
      }),
  });
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  const events: unknown[] = [];
  const unsubscribe = opened.app.service.subscribe(
    { generation: p.generation, sessionId: p.target.sessionId },
    (event) => {
      if (event.name === 'activity.event') events.push(event);
    },
  );
  await p.call(
    'input.send',
    { target: p.target, text: 'Look at it', mode: 'queue' },
    'picture-input',
  );
  await vi.waitFor(() =>
    expect(seen).toMatchObject({
      role: 'toolResult',
      toolCallId: 'picture-call',
      content: expect.arrayContaining([{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }]),
    }),
  );
  expect(JSON.stringify(events)).not.toContain('aW1hZ2U=');
  expect(JSON.stringify(events)).toContain('image/png');
  unsubscribe();
});

it('uses a matching complete-request count through model dispatch instead of rejecting its larger image estimate', async () => {
  const count = vi.fn(async () => 10);
  const f = await fixture([], {
    fauxOptions: { models: [{ id: 'faux-1', contextWindow: 1_000, maxTokens: 50 }] },
    context: {
      compaction: { enabled: false },
      resolveRequestTokenizer: (model) => ({
        id: 'verified.counter',
        providerId: model.provider,
        modelId: model.id,
        countRequest: count,
      }),
    },
  });
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  await p.call(
    'input.send',
    {
      target: p.target,
      text: 'Look at this.',
      mode: 'queue',
      images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }],
    },
    'exact-image',
  );
  await vi.waitFor(async () =>
    expect((await p.query('task.list', { target: p.target })).items[0]?.status).toBe('succeeded'),
  );
  expect(count).toHaveBeenCalled();
  const transcript = await p.query('session.transcript', { target: p.target });
  expect(
    transcript.messages.some(
      (message: any) => message.role === 'assistant' && message.stopReason === 'stop',
    ),
  ).toBe(true);
});

it('does not issue a durable input acknowledgement without a durable input journal', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const existing = { target: p.target, text: 'previously accepted', mode: 'queue' };
  const receipt = await p.call('input.send', existing, 'existing-journal');
  Object.defineProperty(f.persistence.sessions, 'durableInputJournal', {
    value: false,
    configurable: true,
  });
  expect(await p.call('input.send', existing, 'existing-journal')).toEqual(receipt);
  expect(
    await p.response(
      'input.send',
      { target: p.target, text: 'not sent', mode: 'queue' },
      'no-journal',
    ),
  ).toMatchObject({
    ok: false,
    error: { code: 'DURABLE_INPUT_JOURNAL_REQUIRED', effect: 'not_applied' },
  });
  expect(f.persistence.requests.get('no-journal')).toBeNull();
});

it('exposes manual compact through Agent Service and returns its durable outcome without changing the raw transcript', async () => {
  const f = await fixture([], {
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      summarize: async () => 'Manual compact summary.',
    },
  });
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  await p.call(
    'input.send',
    { target: p.target, text: `First turn: ${'base facts '.repeat(300)}`, mode: 'queue' },
    'compact-first',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  const long = `Second request: ${'preserve the important context '.repeat(80)}`;
  await p.call('input.send', { target: p.target, text: long, mode: 'queue' }, 'compact-second');
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  const result = await p.call(
    'context.compact',
    { target: p.target, instructions: 'Keep the exact user goal.' },
    'manual-compact',
  );
  expect(result).toMatchObject({
    target: p.target,
    compaction: {
      reason: 'manual',
      outcome: 'compacted',
      instructionsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      summarizedMessages: expect.any(Number),
    },
  });
  expect(
    await p.call(
      'context.compact',
      { target: p.target, instructions: 'Keep the exact user goal.' },
      'manual-compact',
    ),
  ).toEqual(result);
  expect(
    await p.query('request.get', { requestId: 'manual-compact', originalGeneration: p.generation }),
  ).toMatchObject({ status: 'confirmed', response: { ok: true, result } });
  const transcript = await p.query('session.transcript', { target: p.target });
  expect(
    transcript.messages.some(
      (message: any) => typeof message.content === 'string' && message.content.includes(long),
    ),
  ).toBe(true);
});

it('keeps original messages and a tool receipt queryable after compaction and SQLite reopen', async () => {
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'compact-gate',
      version: '1.0.0',
      tools: [
        {
          name: 'check_item',
          description: 'Check an item',
          parameters: Type.Object({}),
          actionRef: 'check',
          schemaVersion: '1',
          resultSchemaId: 'check.result',
          resultVersion: 1,
          effect: 'write' as const,
        },
      ],
      events: [{ id: 'deny', event: 'before_tool_call' as const, actionRef: 'deny' }],
    },
    bindings: {
      actions: { check: async () => ({ content: [], details: {} }) },
      events: { deny: async () => ({ block: true, reason: 'fixture refusal' }) },
    },
  };
  const f = await fixture([plugin], {
    createAgent: scriptedToolAgent('check_item'),
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      summarize: async () => 'Earlier work summary.',
    },
  });
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  const first = `Original objective: ${'retain original facts '.repeat(300)}`;
  await p.call('input.send', { target: p.target, text: first, mode: 'queue' }, 'receipt-first');
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  const task = opened.persistence.harness.list('task', { sessionId: p.target.sessionId })[0]!;
  const execution = opened.persistence.harness.list('execution', { taskId: task.id })[0]!;
  const target = { ...p.target, taskId: task.id, executionId: execution.id };
  const beforeReceipt = await p.query('execution.invocations', { target });
  expect(beforeReceipt.items).toMatchObject([
    { invocationId: 'plugin-call', receipt: { kind: 'pre_dispatch', effect: 'not_applied' } },
  ]);
  await p.call(
    'input.send',
    { target: p.target, text: 'Later details '.repeat(200), mode: 'queue' },
    'receipt-second',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  expect(
    (await p.call('context.compact', { target: p.target }, 'receipt-compact')).compaction.outcome,
  ).toBe('compacted');
  const before = await p.query('session.transcript', { target: p.target });
  expect(JSON.stringify(before.messages)).toContain(first);
  expect(JSON.stringify(before.messages)).toContain('plugin-call');
  expect(await p.query('execution.invocations', { target })).toEqual(beforeReceipt);
  await opened.app.close();
  opened.database.close();
  const reopened = f.open(false),
    status = await reopened.app.start();
  const next = wire(reopened.app, status.generation);
  expect((await next.query('session.transcript', { target: p.target })).messages).toEqual(
    before.messages,
  );
  expect(await next.query('execution.invocations', { target })).toEqual(beforeReceipt);
});

it('keeps a manual checkpoint across a rejected first reply and a SQLite restart', async () => {
  const requests: string[] = [];
  const f = await fixture([], {
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      policy: { id: 'fixture.checkpoint', version: 1 },
      summarize: async () => 'CHECKPOINT-ONLY',
    },
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, context) => {
          requests.push(JSON.stringify(context.messages));
          const reject = requests.length === 3;
          const message = fauxAssistantMessage(reject ? '' : 'done', {
            stopReason: reject ? 'error' : 'stop',
          });
          const stream = createAssistantMessageEventStream();
          if (reject) stream.push({ type: 'error', reason: 'error', error: message });
          else stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  const send = async (client: ReturnType<typeof wire>, text: string, id: string) => {
    await client.call('input.send', { target: p.target, text, mode: 'queue' }, id);
    await vi.waitFor(async () =>
      expect((await client.query('session.get', { target: p.target })).running).toBe(false),
    );
  };
  await send(p, `ARCHIVED-ONLY ${'base facts '.repeat(300)}`, 'first');
  await send(p, 'retained tail '.repeat(90), 'second');
  expect(
    (await p.call('context.compact', { target: p.target }, 'compact')).compaction.outcome,
  ).toBe('compacted');
  await send(p, 'Rejected first reply', 'third');
  expect(requests[2]).toContain('CHECKPOINT-ONLY');
  expect(requests[2]).not.toContain('ARCHIVED-ONLY');
  await f.app.close();
  f.database.close();
  const reopened = f.open(false);
  const next = wire(reopened.app, (await reopened.app.start()).generation);
  const adoption = vi
    .spyOn(ContextService.prototype, 'adoptProjection')
    .mockRejectedValueOnce(new Error('Temporary source failure'));
  try {
    await send(next, 'Preparation should fail', 'preparation-failure');
    expect(adoption).toHaveBeenCalled();
    expect(requests).toHaveLength(3);
  } finally {
    adoption.mockRestore();
  }
  await send(next, 'Continue after restart', 'fourth');
  expect(requests.at(-1)).toContain('Continue after restart');
  expect(requests.at(-1)).toContain('CHECKPOINT-ONLY');
  expect(requests.at(-1)).not.toContain('ARCHIVED-ONLY');
});

it('keeps the compacted checkpoint after two restarts with changed host context', async () => {
  const requests: string[] = [];
  let hostContext = 'First host instructions';
  const summarize = vi.fn(async () => 'SAVED-CHECKPOINT');
  const f = await fixture([], {
    harnessAssembly: { limitations: () => [hostContext] },
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      policy: { id: 'fixture.checkpoint', version: 1 },
      summarize,
    },
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, context) => {
          requests.push(JSON.stringify(context));
          const message = fauxAssistantMessage('done');
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  const initial = await parent(f.app);
  const send = async (client: ReturnType<typeof wire>, text: string, id: string) => {
    await client.call('input.send', { target: initial.target, text, mode: 'queue' }, id);
    await vi.waitFor(async () =>
      expect((await client.query('session.get', { target: initial.target })).running).toBe(false),
    );
  };
  await send(initial, `ARCHIVED ${'facts '.repeat(300)}`, 'restart-first');
  await send(initial, 'Recent details '.repeat(100), 'restart-second');
  expect(
    (await initial.call('context.compact', { target: initial.target }, 'restart-compact'))
      .compaction.outcome,
  ).toBe('compacted');
  const transcript = (await initial.query('session.transcript', { target: initial.target }))
    .messages;
  await f.app.close();
  f.database.close();

  for (let restart = 1; restart <= 2; restart++) {
    hostContext = `Updated host instructions ${restart}`;
    const reopened = f.open(false);
    const client = wire(reopened.app, (await reopened.app.start()).generation);
    await send(client, `Continue ${restart}`, `restart-${restart}`);
    expect(requests.at(-1)).toContain('SAVED-CHECKPOINT');
    expect(requests.at(-1)).toContain(hostContext);
    expect(requests.at(-1)).not.toContain('ARCHIVED');
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(
      (await client.query('session.transcript', { target: initial.target })).messages.slice(
        0,
        transcript.length,
      ),
    ).toEqual(transcript);
    await reopened.app.close();
    reopened.database.close();
  }
});

it('manually compacts after a completed task with an automatically adopted skill', async () => {
  const skill = {
    id: 'method',
    name: 'Method',
    description: 'Task method',
    tools: [],
    content: 'Keep the task method.',
    locator: 'method',
    version: 1,
  };
  const f = await fixture([], {
    skillProviders: [
      {
        id: 'test-method',
        discover: async () => ({ skills: [skill], issues: [] }),
        load: async () => skill,
      },
    ],
    harnessAssembly: {
      selectSkills: ({ skills }) => skills,
      taskSkillIds: (_title, offered) => offered.map((item) => item.id),
    },
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      summarize: async () => 'Summary of earlier facts.',
    },
  });
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  const first = `First facts: ${'keep this information '.repeat(300)}`;
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: first },
    'skill-compact-first',
  );
  await vi.waitFor(async () =>
    expect((await p.query('task.list', { target: p.target })).items[0]?.status).toBe('succeeded'),
  );
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'Second turn: ' + 'more details '.repeat(200) },
    'skill-compact-second',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  await vi.waitFor(async () =>
    expect((await p.query('task.list', { target: p.target })).items[0]?.status).toBe('succeeded'),
  );
  const before = await p.query('session.transcript', { target: p.target });
  const compacted = await p.call('context.compact', { target: p.target }, 'skill-manual-compact');
  expect(compacted.compaction).toMatchObject({ reason: 'manual', outcome: 'compacted' });
  const after = await p.query('session.transcript', { target: p.target });
  expect(after.messages).toEqual(before.messages);
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'Continue after compaction.' },
    'skill-compact-followup',
  );
  await vi.waitFor(async () => {
    const transcript = await p.query('session.transcript', { target: p.target });
    expect(JSON.stringify(transcript.messages)).toContain('Continue after compaction.');
    expect((await p.query('session.get', { target: p.target })).running).toBe(false);
  });
});

it('persists input during manual compaction and delivers it once after compaction', async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = await fixture([], {
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      summarize: async () => {
        entered();
        await gate;
        return 'Earlier work remains in progress.';
      },
    },
  });
  cleanup.push(async () => release());
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  for (let index = 0; index < 2; index++) {
    await p.call(
      'input.send',
      { target: p.target, text: `History ${index}: ${'context '.repeat(400)}`, mode: 'queue' },
      `manual-history-${index}`,
    );
    await vi.waitFor(async () =>
      expect((await p.query('session.get', { target: p.target })).running).toBe(false),
    );
  }
  const compact = p.call('context.compact', { target: p.target }, 'manual-in-progress');
  await started;
  const queued = await p.call(
    'input.send',
    { target: p.target, text: 'Wait for compact.', mode: 'queue' },
    'manual-queued',
  );
  expect(queued.applied).toBe('queue');
  expect(
    (await opened.persistence.sessions.loadInputJournal!(p.target.sessionId))?.state.pending,
  ).toContainEqual(
    expect.objectContaining({ message: expect.objectContaining({ id: queued.inputId }) }),
  );
  expect((await p.query('input.get', { target: p.target })).pending).toContainEqual(
    expect.objectContaining({ inputId: queued.inputId }),
  );
  release();
  await compact;
  await vi.waitFor(async () => {
    const transcript = await p.query('session.transcript', { target: p.target });
    expect(
      transcript.messages.filter((message: any) => message.miaoInputId === queued.inputId),
    ).toHaveLength(1);
  });
});

it('makes manual compaction wait for the responding turn, then compacts before queued input', async () => {
  let finish!: () => void;
  let calls = 0;
  const f = await fixture([], {
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      summarize: async () => 'Earlier work remains in progress.',
    },
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: () => {
          const stream = createAssistantMessageEventStream();
          const message = fauxAssistantMessage('Working');
          stream.push({ type: 'start', partial: message });
          // Only the first request stays open; the compaction summary and later turns answer at once.
          if (calls++ === 0) finish = () => stream.push({ type: 'done', reason: 'stop', message });
          else stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: `Start work ${'context '.repeat(400)}`, mode: 'queue' },
    'busy-work',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(true),
  );
  let settled = false;
  const compact = p
    .response('context.compact', { target: p.target }, 'busy-compact')
    .finally(() => (settled = true));
  await p.call('input.send', { target: p.target, text: 'Later work', mode: 'queue' }, 'later-work');
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(settled).toBe(false);
  finish();
  expect(await compact).toMatchObject({ ok: true });
});

it('compacts before any of N queued inputs run when a compaction arrives mid-turn', async () => {
  const order: string[] = [];
  let finish!: () => void;
  let calls = 0;
  const f = await fixture([], {
    context: {
      compaction: { reserveTokens: 512, keepRecentTokens: 64 },
      summarize: async () => {
        order.push('compact');
        return 'Earlier work remains in progress.';
      },
    },
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, context) => {
          const stream = createAssistantMessageEventStream();
          const message = fauxAssistantMessage('Working');
          const last = context.messages[context.messages.length - 1] as { content?: unknown };
          order.push(`turn:${JSON.stringify(last?.content).slice(0, 40)}`);
          stream.push({ type: 'start', partial: message });
          if (calls++ === 0) finish = () => stream.push({ type: 'done', reason: 'stop', message });
          else stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: `First ${'context '.repeat(400)}`, mode: 'queue' },
    'first',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(true),
  );
  // N inputs are already on the way when the compaction request arrives.
  const N = 5;
  for (let index = 0; index < N; index++)
    await p.call(
      'input.send',
      { target: p.target, text: `queued-${index}`, mode: 'queue' },
      `queued-${index}`,
    );
  const compact = p.response('context.compact', { target: p.target }, 'sudden-compact');
  // Input accepted during the wait must also stay behind the compaction.
  await p.call(
    'input.send',
    { target: p.target, text: 'queued-late', mode: 'queue' },
    'queued-late',
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(order.filter((entry) => entry === 'compact')).toEqual([]);
  finish();
  expect(await compact).toMatchObject({ ok: true });
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  const users = (await p.query('session.transcript', { target: p.target })).messages
    .filter((message: any) => message.role === 'user')
    .map((message: any) => JSON.stringify(message.content));
  for (const name of [...Array.from({ length: N }, (_, i) => `queued-${i}`), 'queued-late'])
    expect(users.filter((text: string) => text.includes(name))).toHaveLength(1);
  const compactAt = order.indexOf('compact');
  expect(compactAt).toBeGreaterThan(0);
  // Only the first turn ran before the compaction; every queued input ran after it.
  expect(order.slice(0, compactAt).filter((entry) => entry.startsWith('turn:'))).toHaveLength(1);
  expect(order.slice(compactAt).some((entry) => entry.includes('queued-'))).toBe(true);
});

it('automatically compacts a busy Session, retains queued input and restores the raw transcript', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const summarize = vi.fn(async () => {
    await gate;
    return 'The earlier assignments remain in progress.';
  });
  const f = await fixture([], {
    fauxOptions: { models: [{ id: 'faux-1', contextWindow: 10_000, maxTokens: 512 }] },
    context: {
      compaction: {
        triggerFraction: 0.85,
        reserveOutputTokens: true,
        reserveTokens: 512,
        keepRecentTokens: 100,
      },
      summarize,
    },
  });
  cleanup.push(async () => release());
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  const events: any[] = [];
  const unsubscribe = opened.app.service.subscribe(
    { generation: p.generation, sessionId: p.target.sessionId },
    (event) => {
      if (event.name === 'activity.event') events.push(event.payload.event);
    },
  );
  const text = 'Preserve this assignment detail. '.repeat(350);
  for (let i = 0; i < 5 && summarize.mock.calls.length === 0; i++) {
    await p.call(
      'input.send',
      { target: p.target, text: `${i}: ${text}`, mode: 'queue' },
      `auto-${i}`,
    );
    await vi.waitFor(async () =>
      expect(
        summarize.mock.calls.length > 0 ||
          !(await p.query('session.get', { target: p.target })).running,
      ).toBe(true),
    );
  }
  expect(summarize).toHaveBeenCalledOnce();
  const queued = await p.call(
    'input.send',
    { target: p.target, text: 'Queued during compaction.', mode: 'queue' },
    'auto-queued',
  );
  expect((await p.query('input.get', { target: p.target })).pending).toContainEqual(
    expect.objectContaining({ inputId: queued.inputId }),
  );
  const interrupt = await p.call(
    'input.send',
    { target: p.target, text: 'Interrupt waits for compaction.', mode: 'interrupt' },
    'auto-interrupt',
  );
  expect(interrupt.applied).toBe('queue');
  expect((await p.query('input.get', { target: p.target })).pending).toContainEqual(
    expect.objectContaining({ inputId: interrupt.inputId }),
  );
  const steer = await p.call(
    'input.send',
    { target: p.target, text: 'Steer waits for compaction.', mode: 'steer' },
    'auto-steer',
  );
  expect(steer.applied).toBe('steer');
  expect((await p.query('input.get', { target: p.target })).pending).toContainEqual(
    expect.objectContaining({ inputId: steer.inputId }),
  );
  const during = await p.query('session.transcript', { target: p.target });
  expect(JSON.stringify(during.messages)).not.toContain('Steer waits for compaction.');
  expect((await p.query('session.get', { target: p.target })).running).toBe(true);
  release();
  await vi.waitFor(() =>
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'context-compacted',
        reason: 'threshold',
        outcome: 'compacted',
      }),
    ),
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  let before: any;
  await vi.waitFor(
    async () => {
      before = await p.query('session.transcript', { target: p.target });
      const transcript = JSON.stringify(before.messages);
      expect(transcript).toContain('Queued during compaction.');
      expect(transcript).toContain('Interrupt waits for compaction.');
      expect(transcript).toContain('Steer waits for compaction.');
      expect((await p.query('input.get', { target: p.target })).pending).toEqual([]);
      expect((await p.query('session.get', { target: p.target })).running).toBe(false);
    },
    { timeout: 5000 },
  );
  expect(JSON.stringify(before.messages)).toContain(text);
  for (const id of [queued.inputId, interrupt.inputId, steer.inputId])
    expect(before.messages.filter((message: any) => message.miaoInputId === id)).toHaveLength(1);
  unsubscribe();
  await opened.app.close();
  opened.database.close();
  const reopened = f.open(false),
    status = await reopened.app.start();
  const after = await wire(reopened.app, status.generation).query('session.transcript', {
    target: p.target,
  });
  expect(after.messages).toEqual(before.messages);
});

it('passes the bound caller to authorization and rejects disagreement before dispatch', async () => {
  const f = await fixture([], {}, async (request, caller) => {
    if (request.name === 'input.send' && caller?.kind === 'host' && caller.hostId === 'denied')
      throw Object.assign(new Error('Denied by Host policy.'), { code: 'ACCESS_DENIED' });
    if (request.name === 'input.send' && caller?.kind === 'host' && caller.hostId === 'conflict')
      return { kind: 'host', hostId: 'different', label: 'Different' };
  });
  const p = await parent(f.app);
  const request = (id: string) => ({
    protocol: 1 as const,
    kind: 'command' as const,
    name: 'input.send' as const,
    requestId: id,
    generation: p.generation,
    payload: { target: p.target, text: 'blocked', mode: 'queue' as const },
  });
  const denied = f.app.bindAuthenticatedCaller({ kind: 'host', hostId: 'denied', label: 'Denied' });
  expect(await denied.handle(request('auth-denied'))).toMatchObject({
    ok: false,
    error: { code: 'ACCESS_DENIED' },
  });
  const conflict = f.app.bindAuthenticatedCaller({
    kind: 'host',
    hostId: 'conflict',
    label: 'Conflict',
  });
  expect(await conflict.handle(request('auth-conflict'))).toMatchObject({
    ok: false,
    error: { code: 'CALLER_IDENTITY_CONFLICT' },
  });
  expect(f.persistence.requests.get('auth-denied')).toBeNull();
  expect(f.persistence.requests.get('auth-conflict')).toBeNull();
});

it('deduplicates concurrent commands, rejects changed envelopes and protects encrypted durable receipts', async () => {
  const { app, path, persistence } = await fixture(),
    p = await parent(app);
  const payload = {
    workspaceId: 'acceptance',
    parentAgentId: null,
    name: 'secret-acceptance-identity',
  };
  const [a, b] = await Promise.all([
    p.call('identity.create', payload, 'duplicate'),
    p.call('identity.create', payload, 'duplicate'),
  ]);
  expect(a).toEqual(b);
  expect(
    (await persistence.identities.list('acceptance')).filter((v) => v.name === payload.name),
  ).toHaveLength(1);
  expect(
    await p.response('identity.create', { ...payload, name: 'changed' }, 'duplicate'),
  ).toMatchObject({ ok: false, error: { code: 'REQUEST_ID_CONFLICT' } });
  expect(persistence.requests.get('duplicate')).toMatchObject({
    status: 'confirmed',
    response: { ok: true },
  });
  // Identity metadata is public; request payloads and transcript bodies are encrypted columns.
  const record = persistence.requests.get('duplicate')!;
  expect((await readFile(path)).includes(Buffer.from(JSON.stringify(record.response)))).toBe(false);
});

it('preserves paused input FIFO across a real database reopen and never replays an acknowledged input', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  await p.call('input.send', { target: p.target, text: 'kickoff', mode: 'queue' });
  let input = await p.query('input.get', { target: p.target });
  await p.call('input.pause', { target: p.target, expectedRevision: input.revision });
  for (const text of ['first', 'second', 'third'])
    await p.call('input.send', { target: p.target, text, mode: 'queue' }, `input-${text}`);
  input = await p.query('input.get', { target: p.target });
  expect(input.pending.map((v: any) => v.text)).toEqual(['first', 'second', 'third']);
  await f.app.close();
  f.database.close();
  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  expect(status.generation).not.toBe(p.generation);
  expect(
    (await q.query('input.get', { target: p.target })).pending.map((v: any) => v.text),
  ).toEqual(['first', 'second', 'third']);
  expect(
    await q.query('request.get', { requestId: 'input-first', originalGeneration: p.generation }),
  ).toMatchObject({ status: 'confirmed', generation: p.generation });
  expect(
    await q.query('request.get', { requestId: 'input-first', originalGeneration: null }),
  ).toBeNull();
  expect(
    await q.response(
      'input.send',
      { target: p.target, text: 'first', mode: 'queue' },
      'input-first',
    ),
  ).toMatchObject({ ok: false, error: { code: 'REQUEST_ID_CONFLICT' } });
  input = await q.query('input.get', { target: p.target });
  expect(
    await q.response('input.resume', { target: p.target, expectedRevision: input.revision }),
  ).toMatchObject({ ok: true });
  expect(
    await q.response('input.pause', { target: p.target, expectedRevision: input.revision }),
  ).toMatchObject({ ok: false });
  await vi.waitFor(async () =>
    expect((await q.query('input.get', { target: p.target })).pending).toHaveLength(0),
  );
  const transcript = await q.query('session.transcript', { target: p.target });
  const texts = transcript.messages
    .filter((m: any) => m.role === 'user')
    .map((m: any) =>
      typeof m.content === 'string' ? m.content : m.content.map((x: any) => x.text ?? '').join(''),
    );
  expect(texts.join('\n')).toContain('first');
  expect(texts.join('\n')).toContain('second');
  expect(texts.join('\n')).toContain('third');
  expect(texts.join('\n').match(/first/g)).toHaveLength(1);
  const delivered = texts.join('\n');
  expect(delivered.indexOf('first')).toBeLessThan(delivered.indexOf('second'));
  expect(delivered.indexOf('second')).toBeLessThan(delivered.indexOf('third'));
});

it('exposes saved dispatch and held-answer identities without replaying either during queue inspection', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  await p.call('input.send', { target: p.target, text: 'start', mode: 'queue' }, 'start');
  const initial = await p.query('input.get', { target: p.target });
  await p.call('input.pause', { target: p.target, expectedRevision: initial.revision });
  const queued = await p.call(
    'input.send',
    { target: p.target, text: 'queued', mode: 'queue' },
    'queued',
  );
  expect((await p.query('input.get', { target: p.target })).recovery).toEqual({
    dispatchInputIds: [],
    heldOwnerAnswerInputIds: [],
    unknownDeliveryInputIds: [],
    quarantinedInputIds: [],
    quarantinedInputs: [],
  });
  await f.app.close();
  const journal = await f.persistence.sessions.loadInputJournal!(p.target.sessionId);
  expect(journal).toBeDefined();
  const entry = journal!.state.pending.find((value) => value.message.id === queued.inputId);
  if (!entry || entry.kind !== 'queue') throw new Error('queued input unavailable');
  const item = entry.message;
  journal!.dispatch = { inputId: item.id, delivery: 'queue' };
  journal!.heldOwnerAnswers = {
    'held-answer': {
      ...item,
      id: 'held-answer',
      ownerAnswer: { kind: 'owner-answer', requestId: 'owner', toolCallId: 'question' },
    },
  };
  await f.persistence.sessions.saveInputJournal!(p.target.sessionId, journal!);
  f.database.close();
  const reopened = f.open(),
    status = await reopened.app.start(),
    q = wire(reopened.app, status.generation);
  const snapshot = await q.query('input.get', { target: p.target });
  expect(snapshot.recovery).toEqual({
    dispatchInputIds: [queued.inputId],
    heldOwnerAnswerInputIds: ['held-answer'],
    unknownDeliveryInputIds: [],
    quarantinedInputIds: [],
    quarantinedInputs: [],
  });
  expect(snapshot.pending).toEqual(
    expect.arrayContaining([expect.objectContaining({ inputId: queued.inputId })]),
  );
  expect((await q.query('session.get', { target: p.target })).running).toBe(false);
});

it('exposes an unconfirmed legacy steer as unknown without replaying it on inspection', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  await p.call('input.send', { target: p.target, text: 'start', mode: 'queue' }, 'legacy-start');
  const state = await p.query('input.get', { target: p.target });
  await p.call('input.pause', { target: p.target, expectedRevision: state.revision });
  const input = await p.call(
    'input.send',
    { target: p.target, text: 'old steer', mode: 'queue' },
    'legacy-queued',
  );
  await f.app.close();
  const journal = await f.persistence.sessions.loadInputJournal!(p.target.sessionId);
  const entry = journal!.state.pending.find((value) => value.message.id === input.inputId);
  if (!entry || entry.kind !== 'queue') throw new Error('queued input unavailable');
  const { updatedAt: _updatedAt, ...message } = entry.message;
  const legacy = {
    ...journal!,
    state: {
      sessionId: p.target.sessionId,
      queue: [],
      pendingSteers: [{ ...message, runId: 'old-run' }],
      paused: null,
      writeInFlight: false,
    },
  };
  await f.persistence.sessions.saveInputJournal!(
    p.target.sessionId,
    legacy as unknown as NonNullable<typeof journal>,
  );
  f.database.close();
  const reopened = f.open(),
    status = await reopened.app.start(),
    q = wire(reopened.app, status.generation);
  const snapshot = await q.query('input.get', { target: p.target });
  expect(snapshot.pending).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ inputId: input.inputId, kind: 'queue', deliveryState: 'unknown' }),
    ]),
  );
  expect(snapshot.recovery.unknownDeliveryInputIds).toContain(input.inputId);
  expect((await q.query('session.get', { target: p.target })).running).toBe(false);
});

it('queries an exact input-to-Task association through queueing, duplicate requests and database reopen', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'start a turn', mode: 'queue' },
    'association-start',
  );
  const input = await p.query('input.get', { target: p.target });
  await p.call('input.pause', { target: p.target, expectedRevision: input.revision });
  const payload = { target: p.target, text: 'queued exact input', mode: 'queue' };
  const [first, duplicate] = await Promise.all([
    p.call('input.send', payload, 'association-queued'),
    p.call('input.send', payload, 'association-queued'),
  ]);
  expect(duplicate).toEqual(first);
  expect(
    await p.response('input.send', { ...payload, text: 'different' }, 'association-queued'),
  ).toMatchObject({ ok: false, error: { code: 'REQUEST_ID_CONFLICT' } });
  const query = {
    target: p.target,
    requestId: 'association-queued',
    originalGeneration: p.generation,
  };
  expect(await p.query('input.task.get', query)).toMatchObject({
    inputId: first.inputId,
    state: 'waiting',
    task: null,
  });
  expect(
    await p.query('input.task.get', { target: p.target, inputId: first.inputId }),
  ).toMatchObject({
    requestId: 'association-queued',
    originalGeneration: p.generation,
    state: 'waiting',
  });
  await expect(
    p.query('input.task.get', { ...query, inputId: 'wrong-input' }),
  ).rejects.toMatchObject({ code: 'INPUT_RECEIPT_BINDING_MISMATCH' });
  await f.app.close();
  f.database.close();

  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  expect(await q.query('input.task.get', query)).toMatchObject({
    inputId: first.inputId,
    state: 'waiting',
    task: null,
  });
  await expect(
    q.query('input.task.get', { ...query, originalGeneration: status.generation }),
  ).rejects.toMatchObject({ code: 'REQUEST_GENERATION_MISMATCH' });
  const waiting = await q.query('input.get', { target: p.target });
  await q.call('input.resume', { target: p.target, expectedRevision: waiting.revision });
  let taskId = '';
  await vi.waitFor(async () => {
    const association = await q.query('input.task.get', query);
    expect(association).toMatchObject({
      inputId: first.inputId,
      state: 'associated',
      task: p.target,
    });
    taskId = association.task.taskId;
    expect(taskId).toBeTruthy();
  });
  await next.app.close();
  next.database.close();
  const final = f.open(),
    finalStatus = await final.app.start(),
    finalClient = wire(final.app, finalStatus.generation);
  expect(await finalClient.query('input.task.get', query)).toMatchObject({
    state: 'associated',
    task: { ...p.target, taskId },
  });
  expect(
    await finalClient.query('input.task.get', { target: p.target, inputId: first.inputId }),
  ).toMatchObject({
    requestId: 'association-queued',
    state: 'associated',
    task: { ...p.target, taskId },
  });
});

it('recovers an input Task link after its service receipt is lost without replaying the input', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const settle = vi.spyOn(f.persistence.requests, 'settle').mockImplementation(() => {
    throw new Error('receipt write failed');
  });
  const payload = { target: p.target, text: 'one durable input', mode: 'queue' };
  expect(await p.response('input.send', payload, 'lost-input')).toMatchObject({
    ok: false,
    error: { effect: 'unknown' },
  });
  settle.mockRestore();
  const query = { target: p.target, requestId: 'lost-input', originalGeneration: p.generation };
  const link = await p.query('input.task.get', query);
  expect(link).toMatchObject({
    requestStatus: 'pending',
    state: 'associated',
    inputId: expect.any(String),
    task: p.target,
  });
  await f.app.close();
  f.database.close();
  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  expect(await q.query('input.task.get', query)).toMatchObject({
    inputId: link.inputId,
    task: link.task,
    state: 'associated',
  });
  expect(await q.response('input.send', payload, 'lost-input')).toMatchObject({
    ok: false,
    error: { code: 'REQUEST_ID_CONFLICT' },
  });
});

it('cancels one input idempotently and recovers its receipt after a lost acknowledgement and SQLite reopen', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  await p.call('input.send', { target: p.target, text: 'start', mode: 'queue' }, 'cancel-start');
  let state = await p.query('input.get', { target: p.target });
  await p.call('input.pause', { target: p.target, expectedRevision: state.revision });
  const inputs = [];
  for (const text of ['keep', 'cancel-one', 'cancel-two', 'cancel-three'])
    inputs.push(
      await p.call('input.send', { target: p.target, text, mode: 'queue' }, `send-${text}`),
    );
  state = await p.query('input.get', { target: p.target });
  const firstCancel = {
    target: p.target,
    inputId: inputs[1].inputId,
    expectedRevision: state.revision,
  };
  const [first, duplicate] = await Promise.all([
    p.call('input.cancel', firstCancel, 'cancel-one'),
    p.call('input.cancel', firstCancel, 'cancel-one'),
  ]);
  expect(first).toEqual(duplicate);
  expect(first).toMatchObject({
    outcome: 'cancelled',
    inputId: inputs[1].inputId,
    taskId: null,
    batchInputIds: [],
  });
  expect(
    await p.response('input.cancel', { ...firstCancel, inputId: inputs[0].inputId }, 'cancel-one'),
  ).toMatchObject({ ok: false, error: { code: 'REQUEST_ID_CONFLICT' } });
  expect(
    await p.response(
      'input.cancel',
      { ...firstCancel, inputId: inputs[0].inputId },
      'stale-cancel',
    ),
  ).toMatchObject({
    ok: false,
    error: { code: 'AGENT_INPUT_REVISION_CONFLICT', effect: 'not_applied' },
  });
  expect(
    await p.query('input.task.get', { target: p.target, inputId: inputs[1].inputId }),
  ).toMatchObject({ state: 'cancelled', task: null });

  state = await p.query('input.get', { target: p.target });
  const sameGeneration = {
    target: p.target,
    inputId: inputs[2].inputId,
    expectedRevision: state.revision,
  };
  let settle = vi.spyOn(f.persistence.requests, 'settle').mockImplementation(() => {
    throw new Error('lost receipt');
  });
  expect(await p.response('input.cancel', sameGeneration, 'lost-same-generation')).toMatchObject({
    ok: false,
    error: { effect: 'unknown' },
  });
  settle.mockRestore();
  expect(
    await p.query('request.get', {
      requestId: 'lost-same-generation',
      originalGeneration: p.generation,
    }),
  ).toMatchObject({
    status: 'confirmed',
    response: { ok: true, result: { outcome: 'cancelled', inputId: inputs[2].inputId } },
  });
  expect(await p.call('input.cancel', sameGeneration, 'lost-same-generation')).toMatchObject({
    outcome: 'cancelled',
    inputId: inputs[2].inputId,
  });
  state = await p.query('input.get', { target: p.target });
  const lost = { target: p.target, inputId: inputs[3].inputId, expectedRevision: state.revision };
  settle = vi.spyOn(f.persistence.requests, 'settle').mockImplementation(() => {
    throw new Error('lost receipt');
  });
  expect(await p.response('input.cancel', lost, 'lost-cancellation')).toMatchObject({
    ok: false,
    error: { effect: 'unknown' },
  });
  settle.mockRestore();
  await f.app.close();
  f.database.close();

  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  const recovered = await q.query('request.get', {
    requestId: 'lost-cancellation',
    originalGeneration: p.generation,
  });
  expect(recovered).toMatchObject({
    status: 'confirmed',
    generation: p.generation,
    response: {
      ok: true,
      result: {
        target: p.target,
        inputId: inputs[3].inputId,
        outcome: 'cancelled',
        expectedRevision: lost.expectedRevision,
      },
    },
  });
  expect(
    (await q.query('input.get', { target: p.target })).pending.map((item: any) => item.inputId),
  ).toEqual([inputs[0].inputId]);
  expect(
    await q.query('input.task.get', { target: p.target, inputId: inputs[3].inputId }),
  ).toMatchObject({ state: 'cancelled' });
  state = await q.query('input.get', { target: p.target });
  await q.call('input.resume', { target: p.target, expectedRevision: state.revision });
  await vi.waitFor(async () =>
    expect((await q.query('input.get', { target: p.target })).pending).toHaveLength(0),
  );
  const transcript = await q.query('session.transcript', { target: p.target });
  const ids = transcript.messages.map((message: any) => message.miaoInputId);
  expect(ids).toContain(inputs[0].inputId);
  expect(ids).not.toContain(inputs[1].inputId);
  expect(ids).not.toContain(inputs[2].inputId);
  expect(ids).not.toContain(inputs[3].inputId);
});

it('retains authenticated Host and Agent senders through queueing, batching, delivery and restart', async () => {
  const f = await fixture();
  const p = await parent(f.app);
  const { identity } = await p.call('identity.create', {
    workspaceId: 'acceptance',
    parentAgentId: null,
    name: 'Sender',
  });
  const { session } = await p.call('session.create', {
    workspaceId: 'acceptance',
    agentId: identity.agentId,
  });
  const { identity: secondIdentity } = await p.call('identity.create', {
    workspaceId: 'acceptance',
    parentAgentId: null,
    name: 'Second Sender',
  });
  const { session: secondSession } = await p.call('session.create', {
    workspaceId: 'acceptance',
    agentId: secondIdentity.agentId,
  });
  await p.call('input.send', { target: p.target, text: 'start', mode: 'queue' }, 'source-start');
  let state = await p.query('input.get', { target: p.target });
  await p.call('input.pause', { target: p.target, expectedRevision: state.revision });

  const mutableHost = { kind: 'host' as const, hostId: 'host-a', label: 'Host A' };
  const hostAIdentity: AgentServiceCaller = { ...mutableHost };
  const hostBIdentity: AgentServiceCaller = { kind: 'host', hostId: 'host-b', label: 'Host B' };
  const clientFor = (caller: AgentServiceCaller) =>
    new AgentServiceClient(createInProcessAgentTransport(f.app.bindAuthenticatedCaller(caller)), {
      generation: p.generation,
    });
  const hostAClient = clientFor(mutableHost),
    hostBClient = clientFor(hostBIdentity);
  mutableHost.hostId = 'changed-after-binding';
  const payload = { target: p.target, text: 'host message A', mode: 'queue' };
  const hostA = await hostAClient.command(
    'input.send',
    { ...payload, mode: 'queue' },
    'source-host-a',
  );
  expect(hostA).toMatchObject({ source: 'host', sender: hostAIdentity });
  await expect(
    hostBClient.command('input.send', { ...payload, mode: 'queue' }, 'source-host-a'),
  ).rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT' });
  const hostB = await hostBClient.command(
    'input.send',
    { ...payload, text: 'host message B', mode: 'queue' },
    'source-host-b',
  );
  await expect(
    p.response(
      'input.send',
      { ...payload, sender: { agentId: identity.agentId }, source: 'agent' },
      'forged-payload',
    ),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_PROTOCOL_INVALID' });

  const forged = clientFor({
    kind: 'agent',
    agentId: identity.agentId,
    sessionId: p.target.sessionId,
  });
  await expect(
    forged.command(
      'input.send',
      { ...payload, text: 'forged session', mode: 'queue' },
      'forged-session',
    ),
  ).rejects.toMatchObject({ code: 'INVALID_COMMAND' });
  const agentClient = clientFor({
    kind: 'agent',
    agentId: identity.agentId,
    sessionId: session.sessionId,
  });
  const agent = await agentClient.command(
    'input.send',
    { ...payload, text: 'agent message', mode: 'queue' },
    'source-agent',
  );
  expect(agent).toMatchObject({
    source: 'agent',
    sender: { agentId: identity.agentId, sessionId: session.sessionId, taskId: null },
  });
  const secondAgentClient = clientFor({
    kind: 'agent',
    agentId: secondIdentity.agentId,
    sessionId: secondSession.sessionId,
  });
  const secondAgent = await secondAgentClient.command(
    'input.send',
    { ...payload, text: 'second agent message', mode: 'queue' },
    'source-agent-two',
  );
  expect(secondAgent).toMatchObject({
    source: 'agent',
    sender: { agentId: secondIdentity.agentId, sessionId: secondSession.sessionId, taskId: null },
  });
  const inputs = [hostA, hostB, agent, secondAgent];
  const deliveryOrder = inputs;
  state = await p.query('input.get', { target: p.target });
  expect(
    state.pending
      .filter((item: any) => inputs.some((sent) => sent.inputId === item.inputId))
      .map((item: any) => item.sender),
  ).toEqual(deliveryOrder.map((sent) => sent.sender));
  await f.app.close();
  f.database.close();

  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  state = await q.query('input.get', { target: p.target });
  expect(
    state.pending
      .filter((item: any) => inputs.some((sent) => sent.inputId === item.inputId))
      .map((item: any) => item.sender),
  ).toEqual(deliveryOrder.map((sent) => sent.sender));
  await q.call('input.resume', { target: p.target, expectedRevision: state.revision });
  await vi.waitFor(
    async () => expect((await q.query('input.get', { target: p.target })).pending).toHaveLength(0),
    { timeout: 5000 },
  );
  const transcript = await q.query('session.transcript', { target: p.target });
  const taskIds: string[] = [];
  for (const sent of inputs) {
    expect(
      transcript.messages.find((message: any) => message.miaoInputId === sent.inputId),
    ).toMatchObject({ miaoInputSource: sent.source, miaoInputSender: sent.sender });
    const link = await q.query('input.task.get', { target: p.target, inputId: sent.inputId });
    expect(link).toMatchObject({ source: sent.source, sender: sent.sender, state: 'associated' });
    taskIds.push(link.task.taskId);
  }
  expect(taskIds[0]).toEqual(taskIds[1]);
  expect(taskIds[2]).toEqual(taskIds[3]);
  expect(next.persistence.harness.get('task', taskIds[0]!)?.checkpoint.inputBatch).toMatchObject(
    inputs
      .slice(0, 2)
      .map((sent) => ({ inputId: sent.inputId, source: sent.source, sender: sent.sender })),
  );
  expect(next.persistence.harness.get('task', taskIds[2]!)?.checkpoint.inputBatch).toMatchObject(
    inputs
      .slice(2)
      .map((sent) => ({ inputId: sent.inputId, source: sent.source, sender: sent.sender })),
  );
  state = await q.query('input.get', { target: p.target });
  expect(
    await q.call(
      'input.cancel',
      { target: p.target, inputId: hostA.inputId, expectedRevision: state.revision },
      'cancel-delivered-host',
    ),
  ).toMatchObject({
    outcome: 'delivered',
    taskId: taskIds[0],
    batchInputIds: [hostA.inputId, hostB.inputId],
  });
  await next.app.close();
  next.database.close();
  const final = f.open(),
    finalStatus = await final.app.start(),
    last = wire(final.app, finalStatus.generation);
  const restored = await last.query('session.transcript', { target: p.target });
  for (const sent of inputs)
    expect(
      restored.messages.find((message: any) => message.miaoInputId === sent.inputId),
    ).toMatchObject({ miaoInputSender: sent.sender });
});

it('retains an authenticated sender on a steer when the active run observes it', async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const create: NonNullable<AgentRuntimeOptions['createAgent']> = (options) => {
    let calls = 0;
    return createAgent({
      ...options,
      streamFn: () => {
        const message = fauxAssistantMessage('done'),
          stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        if (calls++ === 0) {
          entered();
          void gate.then(() => stream.push({ type: 'done', reason: 'stop', message }));
        } else stream.push({ type: 'done', reason: 'stop', message });
        return stream;
      },
    });
  };
  const f = await fixture([], { createAgent: create }),
    p = await parent(f.app);
  await p.call('input.send', { target: p.target, text: 'start', mode: 'queue' }, 'steer-start');
  await started;
  const sender = { kind: 'host' as const, hostId: 'steer-host', label: 'Steer Host' };
  const client = new AgentServiceClient(
    createInProcessAgentTransport(f.app.bindAuthenticatedCaller(sender)),
    { generation: p.generation },
  );
  const sent = await client.command(
    'input.send',
    { target: p.target, text: 'steer input', mode: 'steer' },
    'trusted-steer',
  );
  expect(sent).toMatchObject({ applied: 'steer', source: 'host', sender });
  release();
  await vi.waitFor(
    async () => {
      const link = await p.query('input.task.get', { target: p.target, inputId: sent.inputId });
      expect(link).toMatchObject({ state: 'associated', source: 'host', sender });
      const transcript = await p.query('session.transcript', { target: p.target });
      expect(
        transcript.messages.find((message: any) => message.miaoInputId === sent.inputId),
      ).toMatchObject({
        miaoInputSource: 'host',
        miaoInputSender: sender,
        miaoInputDelivery: 'steer',
      });
    },
    { timeout: 5000 },
  );
  await f.app.close();
  f.database.close();
  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  expect(
    await q.query('input.task.get', { target: p.target, inputId: sent.inputId }),
  ).toMatchObject({ source: 'host', sender });
  const transcript = await q.query('session.transcript', { target: p.target });
  expect(
    transcript.messages.find((message: any) => message.miaoInputId === sent.inputId),
  ).toMatchObject({ miaoInputSender: sender });
});

it('defers the original owner input, while a steer taken by the loop stays in its run', async () => {
  let enterFirst!: () => void, enterSecond!: () => void;
  let releaseFirst!: () => void, releaseSecond!: () => void;
  const first = new Promise<void>((resolve) => {
    enterFirst = resolve;
  });
  const second = new Promise<void>((resolve) => {
    enterSecond = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const create: NonNullable<AgentRuntimeOptions['createAgent']> = (options) => {
    let calls = 0;
    return createAgent({
      ...options,
      streamFn: () => {
        const message = fauxAssistantMessage('done');
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        const index = calls++;
        if (index === 0) enterFirst();
        if (index === 1) enterSecond();
        void (index === 0 ? firstGate : index === 1 ? secondGate : Promise.resolve()).then(() =>
          stream.push({ type: 'done', reason: 'stop', message }),
        );
        return stream;
      },
    });
  };
  const f = await fixture([], { createAgent: create });
  const p = await parent(f.app);
  const target = p.target;
  try {
    await p.call('input.send', { target, text: 'start', mode: 'queue' }, 'defer-start');
    await first;
    const deferPayload = { target, mode: 'steer' as const, text: 'wait until done' };
    const deferred = await p.call('input.send', deferPayload, 'defer-original');
    const live = await p.call(
      'input.send',
      { target, mode: 'steer', text: 'guide now' },
      'defer-live',
    );
    const before = await p.query('input.get', { target });
    const mutation = { target, inputId: deferred.inputId, expectedRevision: before.revision };
    const changed = await p.call('input.defer', mutation, 'defer-mutation');
    expect(
      changed.input.pending.map(({ inputId, kind, requestId }) => [inputId, kind, requestId]),
    ).toEqual([
      [live.inputId, 'steer', 'defer-live'],
      [deferred.inputId, 'queue', 'defer-original'],
    ]);
    expect(await p.call('input.defer', mutation, 'defer-mutation')).toEqual(changed);
    expect(await p.call('input.send', deferPayload, 'defer-original')).toMatchObject({
      inputId: deferred.inputId,
    });
    releaseFirst();
    await second;
    const during = await p.query('input.get', { target });
    await expect(
      p.call(
        'input.defer',
        { target, inputId: live.inputId, expectedRevision: during.revision },
        'defer-late',
      ),
    ).rejects.toThrow('AGENT_INPUT_NOT_AVAILABLE');
    expect(during.pending.map((item) => item.inputId)).toEqual([deferred.inputId]);
    releaseSecond();
    await vi.waitFor(
      async () => {
        const state = await p.query('input.get', { target });
        const transcript = await p.query('session.transcript', { target });
        expect(state.pending).toHaveLength(0);
        const entries = transcript.messages as Array<{
          miaoInputId?: string;
          miaoInputDelivery?: string;
        }>;
        expect(
          entries
            .filter(({ miaoInputId }) => miaoInputId === live.inputId)
            .map(({ miaoInputDelivery }) => miaoInputDelivery),
        ).toEqual(['steer']);
        expect(
          entries
            .filter(({ miaoInputId }) => miaoInputId === deferred.inputId)
            .map(({ miaoInputDelivery }) => miaoInputDelivery),
        ).toEqual(['queue']);
      },
      { timeout: 5000 },
    );
  } finally {
    releaseFirst();
    releaseSecond();
    await f.app.close();
  }
});

it('attributes an authenticated Agent sender only to its exact live execution', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const { identity } = await p.call('identity.create', {
    workspaceId: 'acceptance',
    parentAgentId: null,
    name: 'Active sender',
  });
  const { session } = await p.call('session.create', {
    workspaceId: 'acceptance',
    agentId: identity.agentId,
  });
  const source = {
    workspaceId: session.workspaceId,
    agentId: session.agentId,
    sessionId: session.sessionId,
  };
  await p.call('input.send', { target: source, text: 'run sender', mode: 'queue' }, 'sender-run');
  let taskId = '';
  await vi.waitFor(async () => {
    const tasks = await p.query('task.list', { target: source });
    const task = tasks.items.find((item: any) => item.status === 'running' && item.executionId);
    expect(task).toBeDefined();
    taskId = task.taskId;
  });
  const client = new AgentServiceClient(
    createInProcessAgentTransport(
      f.app.bindAuthenticatedCaller({
        kind: 'agent',
        agentId: identity.agentId,
        sessionId: session.sessionId,
      }),
    ),
    { generation: p.generation },
  );
  const receipt = await client.command(
    'input.send',
    { target: p.target, text: 'from active agent', mode: 'queue' },
    'active-sender',
  );
  expect(receipt.sender).toMatchObject({
    agentId: identity.agentId,
    sessionId: session.sessionId,
    taskId,
  });
});

it('does not let an Agent-bound caller impersonate a child parent or child sender', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const { child } = await p.call('child.create', {
    parent: p.target,
    parentTaskId: null,
    expectedParentRevision: null,
    task: 'child work',
  });
  const target = {
    workspaceId: child.workspaceId,
    childId: child.childId,
    ownerAgentId: child.ownerAgentId,
    sessionId: child.sessionId,
    parentAgentId: child.parentAgentId,
    parentSessionId: child.parentSessionId,
    parentTaskId: child.parentTaskId,
  };
  const { identity } = await p.call('identity.create', {
    workspaceId: 'acceptance',
    parentAgentId: null,
    name: 'Other',
  });
  const { session } = await p.call('session.create', {
    workspaceId: 'acceptance',
    agentId: identity.agentId,
  });
  const other = new AgentServiceClient(
    createInProcessAgentTransport(
      f.app.bindAuthenticatedCaller({
        kind: 'agent',
        agentId: identity.agentId,
        sessionId: session.sessionId,
      }),
    ),
    { generation: p.generation },
  );
  await expect(
    other.command('child.send', { target, text: 'forged parent', mode: 'queue' }, 'forged-parent'),
  ).rejects.toMatchObject({ code: 'CALLER_IDENTITY_MISMATCH' });
  const parentClient = new AgentServiceClient(
    createInProcessAgentTransport(
      f.app.bindAuthenticatedCaller({
        kind: 'agent',
        agentId: p.target.agentId,
        sessionId: p.target.sessionId,
      }),
    ),
    { generation: p.generation },
  );
  await expect(
    parentClient.command(
      'child.reply',
      { source: target, text: 'forged child', expectReply: false },
      'forged-child',
    ),
  ).rejects.toMatchObject({ code: 'CALLER_IDENTITY_MISMATCH' });
});

it('queries the persisted Task association while the original input request is still in flight', async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  let block = false;
  const f = await fixture([], {
    skillProviders: [
      {
        id: 'delayed',
        discover: async () => {
          if (block) {
            entered();
            await gate;
          }
          return { skills: [], issues: [] };
        },
        load: async () => undefined,
      },
    ],
  });
  const p = await parent(f.app);
  block = true;
  const pending = p.response(
    'input.send',
    { target: p.target, text: 'in flight', mode: 'queue' },
    'inflight-input',
  );
  try {
    await started;
    const link = await p.query('input.task.get', {
      target: p.target,
      requestId: 'inflight-input',
      originalGeneration: p.generation,
    });
    expect(link).toMatchObject({
      requestStatus: 'pending',
      state: 'associated',
      inputId: expect.any(String),
      task: p.target,
    });
  } finally {
    release();
  }
  expect(await pending).toMatchObject({ ok: true });
});

it.each(['missing', 'unknown placeholder'] as const)(
  'checkpoints and restores an exact Host-confirmed interrupted tool result (%s)',
  async (previous) => {
    let entered!: () => void, releaseRecovery!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    let requests = 0,
      observed: unknown;
    const execute = vi.fn(async (_args: unknown, context: PluginCallContext) => {
      entered();
      await new Promise<void>((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(new Error('stopped')), {
          once: true,
        });
      });
      return { content: [], details: {} };
    });
    const plugin = {
      manifest: {
        protocol: 1 as const,
        id: 'recovery',
        version: '1',
        tools: [
          {
            name: 'recoverable_write',
            description: 'Write once',
            parameters: Type.Object({}),
            actionRef: 'write',
            schemaVersion: '1',
            effect: 'write' as const,
          },
        ],
      },
      bindings: { actions: { write: execute } },
    };
    const recover = vi.fn(async () => {
      await recoveryGate;
      return {
        content: [{ type: 'text' as const, text: 'verified original result' }],
        details: { original: true },
        isError: false,
      };
    });
    const f = await fixture([plugin], {
      checkpointToolCall: ({ toolName }) => toolName === 'recoverable_write',
      recoverInterruptedTool: recover,
      createAgent: (options) =>
        createAgent({
          ...options,
          streamFn: (_model, context) => {
            const first = requests++ === 0;
            if (!first)
              observed = context.messages.find(
                (message) =>
                  message.role === 'toolResult' && message.toolCallId === 'original-call',
              );
            const message = first
              ? fauxAssistantMessage(
                  fauxToolCall('recoverable_write', {}, { id: 'original-call' }),
                  {
                    stopReason: 'toolUse',
                  },
                )
              : fauxAssistantMessage('done');
            const stream = createAssistantMessageEventStream();
            stream.push({ type: 'start', partial: message });
            stream.push({ type: 'done', reason: first ? 'toolUse' : 'stop', message });
            return stream;
          },
        }),
    });
    const p = await parent(f.app);
    await p.call('input.send', { target: p.target, text: 'write once', mode: 'queue' });
    await started;
    const checkpoint = await f.persistence.sessions.loadTranscript(p.target.sessionId);
    expect(
      checkpoint?.messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.content.some((part) => part.type === 'toolCall' && part.id === 'original-call'),
      ),
    ).toBe(true);
    expect(
      checkpoint?.messages.some(
        (message) => message.role === 'toolResult' && message.toolCallId === 'original-call',
      ),
    ).toBe(false);
    const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0]!;
    await f.app.close();
    const cancelled = f.persistence.harness.get('task', task.id)!;
    f.persistence.harness.put(
      { ...cancelled, status: 'interrupted', revision: cancelled.revision + 1 },
      cancelled.revision,
    );
    if (previous === 'unknown placeholder')
      checkpoint!.messages.push({
        role: 'toolResult',
        toolCallId: 'original-call',
        toolName: 'recoverable_write',
        content: [{ type: 'text', text: 'Previous outcome unknown' }],
        details: { interrupted: true, outcome: 'unknown' },
        isError: true,
        timestamp: Date.now(),
      });
    await f.persistence.sessions.saveTranscript(checkpoint!);
    f.database.close();
    const next = f.open(false),
      status = await next.app.start(),
      q = wire(next.app, status.generation);
    const saved = await q.query('task.get', { workspaceId: p.target.workspaceId, taskId: task.id });
    const resume = q.response('task.resume', {
      target: {
        ...p.target,
        taskId: task.id,
        executionId: saved.executionId,
        expectedRevision: saved.revision,
      },
    });
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(1));
    const followUp = await q.call('input.send', {
      target: p.target,
      text: 'after recovery',
      mode: 'queue',
    });
    expect(requests).toBe(1);
    expect(recover.mock.calls[0]![0]).toMatchObject({
      ...p.target,
      taskId: task.id,
      toolCallId: 'original-call',
      toolName: 'recoverable_write',
      args: {},
    });
    releaseRecovery();
    expect(await resume).toMatchObject({ ok: true });
    await vi.waitFor(() =>
      expect(observed).toMatchObject({
        role: 'toolResult',
        toolCallId: 'original-call',
        content: [{ type: 'text', text: 'verified original result' }],
        details: { original: true },
        isError: false,
      }),
    );
    expect(execute).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => {
      const transcript = await q.query('session.transcript', { target: p.target });
      expect(
        transcript.messages.filter((message: any) => message.miaoInputId === followUp.inputId),
      ).toHaveLength(1);
    });
  },
);

it('permits a new turn after a stopped interrupted tool while preserving the unknown outcome', async () => {
  let enter!: () => void;
  const started = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const execute = vi.fn(async (_args: unknown, context: PluginCallContext) => {
    enter();
    await new Promise<void>((_resolve, reject) =>
      context.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }),
    );
    return { content: [], details: {} };
  });
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'stopped-writer',
      version: '1',
      tools: [
        {
          name: 'stopped_write',
          description: 'Write once',
          parameters: Type.Object({}),
          actionRef: 'write',
          schemaVersion: '1',
          effect: 'write' as const,
        },
      ],
    },
    bindings: { actions: { write: execute } },
  };
  let calls = 0,
    observed: unknown;
  const f = await fixture([plugin], {
    checkpointToolCall: ({ toolName }) => toolName === 'stopped_write',
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, context) => {
          const first = calls++ === 0;
          if (!first)
            observed = context.messages.find(
              (message) => message.role === 'toolResult' && message.toolCallId === 'stopped-call',
            );
          const message = first
            ? fauxAssistantMessage(fauxToolCall('stopped_write', {}, { id: 'stopped-call' }), {
                stopReason: 'toolUse',
              })
            : fauxAssistantMessage('new turn completed');
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'done', reason: first ? 'toolUse' : 'stop', message });
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  await p.call('input.send', { target: p.target, text: 'write once', mode: 'queue' });
  await started;
  const checkpoint = await f.persistence.sessions.loadTranscript(p.target.sessionId);
  await f.app.close();
  await f.persistence.sessions.saveTranscript(checkpoint!);
  f.database.close();
  const next = f.open(false),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  await q.call('input.send', { target: p.target, text: 'new request', mode: 'queue' });
  const queue = await q.query('input.get', { target: p.target });
  if (queue.paused)
    await q.call('input.resume', { target: p.target, expectedRevision: queue.revision });
  await vi.waitFor(() =>
    expect(observed).toMatchObject({
      role: 'toolResult',
      toolCallId: 'stopped-call',
      isError: true,
      details: { interrupted: true, outcome: 'unknown' },
    }),
  );
  expect(execute).toHaveBeenCalledTimes(1);
});

it('retains a dispatched plugin write as unknown across Service close and a real SQLite reopen', async () => {
  let entered!: () => void, release!: () => void, stopped!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const aborted = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const execute = vi.fn(async (_args: unknown, context: PluginCallContext) => {
    context.signal.addEventListener('abort', stopped, { once: true });
    entered();
    await gate;
    return { content: [], details: { receipt: pluginReceipt(context) } };
  });
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'writer',
      version: '2.0.0',
      tools: [
        {
          name: 'write_item',
          description: 'Write an item',
          parameters: Type.Object({}),
          actionRef: 'write',
          schemaVersion: '3',
          resultSchemaId: 'writer.result',
          resultVersion: 4,
          effect: 'write' as const,
        },
      ],
    },
    bindings: { actions: { write: execute } },
  };
  const f = await fixture([plugin], {
    createAgent: scriptedToolAgent('write_item'),
    pluginEffectVerifier: async ({ receipt }) => ({
      receipt: receipt as EffectReceipt,
      dispatch: 'dispatched',
    }),
  });
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'write once', mode: 'queue' },
    'write-input',
  );
  await started;
  const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0]!;
  const execution = f.persistence.harness.list('execution', { taskId: task.id })[0]!;
  const target = { ...p.target, taskId: task.id, executionId: execution.id };
  expect((await p.query('execution.invocations', { target })).items).toMatchObject([
    {
      invocationId: 'plugin-call',
      state: 'pending',
      effect: 'unknown',
      processGeneration: p.generation,
      pluginId: 'writer',
      pluginVersion: '2.0.0',
      toolSchemaVersion: '3',
      resultSchemaId: 'writer.result',
      resultVersion: 4,
    },
  ]);
  const closing = p.call(
    'service.close',
    { mode: 'cancel', reason: 'stop while write is in flight' },
    'close-write',
  );
  await aborted;
  release();
  expect(await closing).toMatchObject({
    closed: true,
    unresolvedEffects: [
      expect.objectContaining({ invocationId: 'plugin-call', effect: 'unknown' }),
    ],
  });
  f.database.close();

  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  const observed = await q.query('execution.invocations', { target });
  expect(observed.items).toMatchObject([
    {
      invocationId: 'plugin-call',
      state: 'unknown',
      effect: 'unknown',
      pluginId: 'writer',
      pluginVersion: '2.0.0',
      resultSchemaId: 'writer.result',
      resultVersion: 4,
      receipt: null,
    },
  ]);
  expect(
    await q.query('request.get', { requestId: 'write-input', originalGeneration: p.generation }),
  ).toMatchObject({ status: 'confirmed' });
  const recoveredTask = await q.query('task.get', {
    workspaceId: p.target.workspaceId,
    taskId: task.id,
  });
  // The close cancelled the work, so resume is refused for its real status, never for the
  // historical unknown, and the unknown write is never replayed.
  expect(
    await q.response(
      'task.resume',
      {
        target: {
          ...p.target,
          taskId: task.id,
          executionId: recoveredTask.executionId,
          expectedRevision: recoveredTask.revision,
        },
      },
      'do-not-replay',
    ),
  ).toMatchObject({ ok: false, error: { code: 'INVALID_COMMAND' } });
  expect(execute).toHaveBeenCalledTimes(1);
});

it('exposes an authoritative pre-dispatch refusal without invoking the plugin action', async () => {
  const execute = vi.fn(async () => ({ content: [], details: {} }));
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'gate',
      version: '1.0.0',
      tools: [
        {
          name: 'write_item',
          description: 'Write an item',
          parameters: Type.Object({}),
          actionRef: 'write',
          schemaVersion: '2',
          resultSchemaId: 'gate.result',
          resultVersion: 3,
          effect: 'write' as const,
        },
      ],
      events: [{ id: 'deny', event: 'before_tool_call' as const, actionRef: 'deny' }],
    },
    bindings: {
      actions: { write: execute },
      events: { deny: async () => ({ block: true, reason: 'denied' }) },
    },
  };
  const f = await fixture([plugin], { createAgent: scriptedToolAgent('write_item') }),
    p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'request write', mode: 'queue' },
    'blocked-input',
  );
  await vi.waitFor(async () => {
    const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
    const execution = task && f.persistence.harness.list('execution', { taskId: task.id })[0];
    expect(execution).toBeDefined();
    const result = await p.query('execution.invocations', {
      target: { ...p.target, taskId: task!.id, executionId: execution!.id },
    });
    expect(result.items).toMatchObject([
      {
        invocationId: 'plugin-call',
        state: 'not_applied',
        effect: 'not_applied',
        pluginId: 'gate',
        toolSchemaVersion: '2',
        resultSchemaId: 'gate.result',
        resultVersion: 3,
        receipt: {
          kind: 'pre_dispatch',
          authority: 'miao.agent.pre-dispatch/1',
          effect: 'not_applied',
        },
      },
    ]);
  });
  expect(execute).not.toHaveBeenCalled();
});

it('records invalid plugin arguments as a pre-dispatch refusal, without calling the action', async () => {
  const execute = vi.fn(async () => ({ content: [], details: {} }));
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'schema-gate',
      version: '1.0.0',
      tools: [
        {
          name: 'write_item',
          description: 'Write an item',
          parameters: Type.Object({ required: Type.String() }),
          actionRef: 'write',
          schemaVersion: '2',
          resultSchemaId: 'schema-gate.result',
          resultVersion: 3,
          effect: 'write' as const,
        },
      ],
    },
    bindings: { actions: { write: execute } },
  };
  const f = await fixture([plugin], { createAgent: scriptedToolAgent('write_item') }),
    p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'request invalid write', mode: 'queue' },
    'invalid-input',
  );
  await vi.waitFor(async () => {
    const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
    const execution = task && f.persistence.harness.list('execution', { taskId: task.id })[0];
    expect(execution).toBeDefined();
    const result = await p.query('execution.invocations', {
      target: { ...p.target, taskId: task!.id, executionId: execution!.id },
    });
    expect(result.items).toMatchObject([
      {
        invocationId: 'plugin-call',
        state: 'not_applied',
        effect: 'not_applied',
        pluginId: 'schema-gate',
        resultSchemaId: 'schema-gate.result',
        resultVersion: 3,
        receipt: {
          kind: 'pre_dispatch',
          reasonCode: 'TOOL_PRE_DISPATCH_REJECTED',
          dispatch: 'not_dispatched',
        },
      },
    ]);
  });
  expect(execute).not.toHaveBeenCalled();
});

it('publishes only a Host-verified plugin receipt bound to its invocation and result version', async () => {
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'verified',
      version: '1.5.0',
      tools: [
        {
          name: 'write_item',
          description: 'Write an item',
          parameters: Type.Object({}),
          actionRef: 'write',
          schemaVersion: '2',
          resultSchemaId: 'verified.result',
          resultVersion: 7,
          effect: 'write' as const,
        },
      ],
    },
    bindings: {
      actions: {
        write: async (_args: unknown, context: PluginCallContext) => ({
          content: [],
          details: { receipt: pluginReceipt(context) },
        }),
      },
    },
  };
  const f = await fixture([plugin], {
    createAgent: scriptedToolAgent('write_item'),
    pluginEffectVerifier: async ({ receipt }) => ({
      receipt: receipt as EffectReceipt,
      dispatch: 'dispatched',
    }),
  });
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'write with receipt', mode: 'queue' },
    'verified-input',
  );
  let target!: {
    workspaceId: string;
    agentId: string | null;
    sessionId: string;
    taskId: string;
    executionId: string;
  };
  await vi.waitFor(async () => {
    const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
    const execution = task && f.persistence.harness.list('execution', { taskId: task.id })[0];
    expect(execution).toBeDefined();
    target = { ...p.target, taskId: task!.id, executionId: execution!.id };
    const result = await p.query('execution.invocations', { target });
    expect(result.items).toMatchObject([
      {
        state: 'returned',
        effect: 'committed',
        pluginId: 'verified',
        pluginVersion: '1.5.0',
        toolSchemaVersion: '2',
        resultSchemaId: 'verified.result',
        resultVersion: 7,
        receipt: {
          kind: 'effect',
          id: 'plugin-call',
          invocationId: 'plugin-call',
          toolName: 'write_item',
          resultVersion: 7,
          effect: 'committed',
        },
      },
    ]);
  });
  const client = new AgentServiceClient(createInProcessAgentTransport(f.app.service), {
    generation: p.generation,
  });
  expect(
    (await client.query('execution.invocations', { target }, 'client-invocations')).items,
  ).toHaveLength(1);
  expect(
    await client.query(
      'input.task.get',
      { target: p.target, requestId: 'verified-input', originalGeneration: p.generation },
      'client-input',
    ),
  ).toMatchObject({ state: 'associated', task: { ...p.target, taskId: target.taskId } });
  client.dispose();
  await f.app.close();
  f.database.close();
  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  expect((await q.query('execution.invocations', { target })).items).toMatchObject([
    {
      state: 'returned',
      effect: 'committed',
      processGeneration: p.generation,
      pluginId: 'verified',
      resultSchemaId: 'verified.result',
      resultVersion: 7,
      receipt: {
        kind: 'effect',
        invocationId: 'plugin-call',
        dispatch: 'dispatched',
        effect: 'committed',
      },
    },
  ]);
});

it('updates an idle Session to the new plugin receipt version after a same-schema reload', async () => {
  const makePlugin = (version: string, resultVersion: number) => ({
    manifest: {
      protocol: 1 as const,
      id: 'reload-writer',
      version,
      tools: [
        {
          name: 'write_item',
          description: 'Write an item',
          parameters: Type.Object({}),
          actionRef: 'write',
          schemaVersion: '1',
          resultSchemaId: 'reload.result',
          resultVersion,
          effect: 'write' as const,
        },
      ],
    },
    bindings: {
      actions: {
        write: async (_args: unknown, context: PluginCallContext) => ({
          content: [],
          details: { receipt: pluginReceipt(context) },
        }),
      },
    },
  });
  const f = await fixture([makePlugin('1.0.0', 1)], {
    createAgent: scriptedToolAgent('write_item'),
    pluginEffectVerifier: async ({ receipt }) => ({
      receipt: receipt as EffectReceipt,
      dispatch: 'dispatched',
    }),
  });
  const p = await parent(f.app);
  await f.app.reloadPlugin(makePlugin('2.0.0', 2));
  await p.call(
    'input.send',
    { target: p.target, text: 'write using the new version', mode: 'queue' },
    'reload-input',
  );
  await vi.waitFor(async () => {
    const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
    const execution = task && f.persistence.harness.list('execution', { taskId: task.id })[0];
    expect(execution).toBeDefined();
    const result = await p.query('execution.invocations', {
      target: { ...p.target, taskId: task!.id, executionId: execution!.id },
    });
    expect(result.items).toMatchObject([
      {
        pluginId: 'reload-writer',
        pluginVersion: '2.0.0',
        resultVersion: 2,
        state: 'returned',
        receipt: { resultVersion: 2, effect: 'committed' },
      },
    ]);
  });
});

it('exposes not_applied only when the Host verifies rejection before its effect dispatch', async () => {
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'host-gate',
      version: '1.0.0',
      tools: [
        {
          name: 'write_item',
          description: 'Write an item',
          parameters: Type.Object({}),
          actionRef: 'write',
          schemaVersion: '1',
          resultSchemaId: 'host-gate.result',
          resultVersion: 2,
          effect: 'write' as const,
        },
      ],
    },
    bindings: {
      actions: {
        write: async (_args: unknown, context: PluginCallContext) => ({
          content: [],
          details: {
            receipt: {
              ...pluginReceipt(context),
              status: 'failed' as const,
              effect: 'not_applied' as const,
            },
          },
        }),
      },
    },
  };
  const f = await fixture([plugin], {
    createAgent: scriptedToolAgent('write_item'),
    pluginEffectVerifier: async ({ receipt }) => ({
      receipt: receipt as EffectReceipt,
      dispatch: 'not_dispatched',
    }),
  });
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'request write', mode: 'queue' },
    'host-refusal',
  );
  await vi.waitFor(async () => {
    const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
    const execution = task && f.persistence.harness.list('execution', { taskId: task.id })[0];
    expect(execution).toBeDefined();
    const result = await p.query('execution.invocations', {
      target: { ...p.target, taskId: task!.id, executionId: execution!.id },
    });
    expect(result.items).toMatchObject([
      {
        state: 'not_applied',
        effect: 'not_applied',
        resultSchemaId: 'host-gate.result',
        resultVersion: 2,
        receipt: {
          kind: 'effect',
          invocationId: 'plugin-call',
          dispatch: 'not_dispatched',
          effect: 'not_applied',
        },
      },
    ]);
  });
});

it('keeps a timed-out or unverified plugin write unknown and shows the model an error', async () => {
  for (const mode of ['timeout', 'unverified'] as const) {
    const plugin = {
      manifest: {
        protocol: 1 as const,
        id: `writer-${mode}`,
        version: '1.0.0',
        tools: [
          {
            name: 'write_item',
            description: 'Write an item',
            parameters: Type.Object({}),
            actionRef: 'write',
            schemaVersion: '1',
            resultSchemaId: 'writer.result',
            resultVersion: 1,
            effect: 'write' as const,
          },
        ],
      },
      bindings: {
        actions: {
          write: async (_args: unknown, context: PluginCallContext) => {
            if (mode === 'timeout') throw new Error('timeout after dispatch');
            return {
              content: [{ type: 'text' as const, text: 'unverified success' }],
              details: { receipt: pluginReceipt(context) },
            };
          },
        },
      },
    };
    const f = await fixture([plugin], { createAgent: scriptedToolAgent('write_item') }),
      p = await parent(f.app);
    await p.call(
      'input.send',
      { target: p.target, text: 'write', mode: 'queue' },
      `unknown-${mode}`,
    );
    await vi.waitFor(async () => {
      const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
      const execution = task && f.persistence.harness.list('execution', { taskId: task.id })[0];
      expect(execution).toBeDefined();
      const result = await p.query('execution.invocations', {
        target: { ...p.target, taskId: task!.id, executionId: execution!.id },
      });
      expect(result.items).toMatchObject([{ state: 'unknown', effect: 'unknown', receipt: null }]);
      const transcript = await p.query('session.transcript', { target: p.target });
      const toolResult = transcript.messages.find(
        (message: any) => message.role === 'toolResult' && message.toolCallId === 'plugin-call',
      );
      expect(toolResult).toMatchObject({
        isError: true,
        content: [
          expect.objectContaining({
            text: mode === 'timeout' ? 'timeout after dispatch' : 'unverified success',
          }),
          expect.objectContaining({ text: expect.stringContaining('effect is unknown') }),
        ],
      });
    });
  }
});

it('dispatches a new invocation of the same unknown plugin write without replaying the first', async () => {
  const execute = vi.fn(async () => ({
    content: [{ type: 'text' as const, text: 'unconfirmed' }],
    details: {},
  }));
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'writer',
      version: '1.0.0',
      tools: [
        {
          name: 'write_item',
          description: 'Write an item',
          parameters: Type.Object({}),
          actionRef: 'write',
          schemaVersion: '1',
          resultSchemaId: 'writer.result',
          resultVersion: 1,
          effect: 'write' as const,
        },
      ],
    },
    bindings: { actions: { write: execute } },
  };
  const f = await fixture([plugin], { createAgent: scriptedToolAgent('write_item', true) }),
    p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'write once', mode: 'queue' },
    'no-replay-input',
  );
  await vi.waitFor(async () => {
    const task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
    const execution = task && f.persistence.harness.list('execution', { taskId: task.id })[0];
    expect(execution).toBeDefined();
    const result = await p.query('execution.invocations', {
      target: { ...p.target, taskId: task!.id, executionId: execution!.id },
    });
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          invocationId: 'plugin-call',
          state: 'unknown',
          effect: 'unknown',
        }),
        expect.objectContaining({
          invocationId: 'plugin-retry',
          state: 'unknown',
          effect: 'unknown',
          receipt: null,
        }),
      ]),
    );
  });
  expect(execute).toHaveBeenCalledTimes(2);
});

it('does not reopen admission when close races startup', async () => {
  const { app } = await fixture();
  const starting = app.start(),
    closing = app.close();
  await Promise.allSettled([starting, closing]);
  await expect(app.start()).rejects.toMatchObject({ code: 'SERVICE_CLOSED' });
});

it.each([false, true])(
  'reconciles an exact legacy child message while preserving unrelated uncertainty: %s',
  async (unrelated) => {
    const f = await fixture([], { fauxOptions: { tokensPerSecond: 100 } });
    const p = await parent(f.app);
    const created = await p.call(
      'child.create',
      {
        parent: p.target,
        parentTaskId: null,
        expectedParentRevision: null,
        task: 'Explain a detail.',
      },
      'legacy-child',
    );
    const child = created.child;
    const ref = (v: any) => ({
      workspaceId: v.workspaceId,
      childId: v.childId,
      ownerAgentId: v.ownerAgentId,
      sessionId: v.sessionId,
      parentAgentId: v.parentAgentId,
      parentSessionId: v.parentSessionId,
      parentTaskId: v.parentTaskId,
    });
    const reply = await p.call(
      'child.reply',
      { source: ref(child), text: 'The detail is ready.', expectReply: false },
      'legacy-message',
    );
    await vi.waitFor(
      async () =>
        expect(
          (await f.persistence.sessions.loadInputJournal!(p.target.sessionId))?.delivered,
        ).toContain(reply.inputId),
      { timeout: 10_000 },
    );
    await vi.waitFor(
      async () =>
        expect(
          (
            await p.query('task.get', {
              workspaceId: child.workspaceId,
              taskId: created.task.taskId,
            })
          ).status,
        ).toBe('succeeded'),
      { timeout: 10_000 },
    );
    const task = await p.query('task.get', {
      workspaceId: child.workspaceId,
      taskId: created.task.taskId,
    });
    const now = Date.now();
    const record = {
      kind: 'journal' as const,
      revision: 0,
      workspaceId: child.workspaceId,
      agentId: child.ownerAgentId,
      sessionId: child.sessionId,
      storeId: null,
      taskId: task.taskId,
      executionId: task.executionId,
      createdAt: now,
      updatedAt: now,
    };
    f.persistence.harness.put(
      {
        ...record,
        id: 'legacy-message-start',
        type: 'tool.started',
        data: {
          invocationId: 'legacy-message',
          toolName: 'agent_message_parent',
          contract: null,
          effect: 'unknown',
        },
      },
      null,
    );
    f.persistence.harness.put(
      {
        ...record,
        id: 'legacy-message-end',
        type: 'tool.completed',
        data: {
          invocationId: 'legacy-message',
          toolName: 'agent_message_parent',
          resultStatus: 'returned',
          late: false,
        },
      },
      null,
    );
    if (unrelated)
      f.persistence.harness.put(
        {
          ...record,
          id: 'unrelated-start',
          type: 'tool.started',
          data: {
            invocationId: 'unrelated',
            toolName: 'unknown_write',
            contract: null,
            effect: 'unknown',
          },
        },
        null,
      );
    const current = await p.query('child.get', { parent: p.target, childId: child.childId });
    const unload = p.call(
      'child.unload',
      { target: { ...ref(current), expectedRevision: current.revision }, reason: 'Cleanup' },
      'unload',
    );
    await expect(unload).resolves.toMatchObject({ unloaded: true, historyRetained: true });
    if (!unrelated) {
      expect(
        await p.query('session.get', {
          target: {
            workspaceId: child.workspaceId,
            agentId: child.ownerAgentId,
            sessionId: child.sessionId,
          },
        }),
      ).toMatchObject({ loaded: false });
    }
    const reconciled = f.persistence.harness
      .list('journal', { taskId: task.taskId })
      .filter((row) => row.type === 'tool.reconciled');
    expect(reconciled).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ invocationId: 'legacy-message', inputId: reply.inputId }),
      }),
    ]);
    expect(
      f.persistence.harness
        .list('journal', { taskId: task.taskId })
        .some((row) => row.data.invocationId === 'unrelated' && row.type === 'tool.reconciled'),
    ).toBe(false);
  },
);

it('creates an independent child, enforces its parent binding, stops dispatch and retains unloaded history', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const created = await p.call(
    'child.create',
    { parent: p.target, parentTaskId: null, expectedParentRevision: null, task: 'child work' },
    'child-create',
  );
  const child = created.child;
  const ref = (v: any) => ({
    workspaceId: v.workspaceId,
    childId: v.childId,
    ownerAgentId: v.ownerAgentId,
    sessionId: v.sessionId,
    parentAgentId: v.parentAgentId,
    parentSessionId: v.parentSessionId,
    parentTaskId: v.parentTaskId,
  });
  expect(child).toMatchObject({
    identityMode: 'independent',
    parentAgentId: p.target.agentId,
    parentSessionId: p.target.sessionId,
  });
  expect(child.ownerAgentId).not.toBe(p.target.agentId);
  const childSession = {
    workspaceId: child.workspaceId,
    agentId: child.ownerAgentId,
    sessionId: child.sessionId,
  };
  expect(await p.query('child.resolve', { target: childSession })).toMatchObject({
    childId: child.childId,
    parentSessionId: p.target.sessionId,
    ownerAgentId: child.ownerAgentId,
  });
  expect(await p.query('child.resolve', { target: p.target })).toBeNull();
  await expect(
    p.query('child.resolve', { target: { ...childSession, workspaceId: 'other' } }),
  ).rejects.toBeDefined();
  expect(await f.persistence.identities.get(child.ownerAgentId)).toMatchObject({
    parentAgentId: p.target.agentId,
  });
  await expect(
    p.call('child.send', {
      target: { ...ref(child), parentSessionId: 'wrong-session' },
      text: 'must reject',
      mode: 'queue',
    }),
  ).rejects.toBeDefined();
  expect(
    await p.call('child.reply', { source: ref(child), text: 'child progress', expectReply: false }),
  ).toMatchObject({
    durable: true,
    target: p.target,
    source: 'agent',
    sender: { agentId: child.ownerAgentId, sessionId: child.sessionId },
  });
  const current = await p.query('task.get', {
    workspaceId: 'acceptance',
    taskId: created.task.taskId,
  });
  const beforeStop = await p.query('child.get', { parent: p.target, childId: child.childId });
  const stopped = await p.call('child.stop', {
    target: { ...ref(beforeStop), expectedRevision: beforeStop.revision },
    taskId: current.taskId,
    executionId: current.executionId,
    expectedTaskRevision: current.revision,
    reason: 'acceptance stop',
  });
  expect(stopped).toMatchObject({
    durable: true,
    drained: true,
    admissionClosed: true,
    taskStatus: 'cancelled',
    activeExecutions: 0,
    unsettled: 0,
    unresolvedEffects: [],
  });
  const now = Date.now(),
    uncertain = {
      kind: 'journal' as const,
      id: 'acceptance-unknown',
      revision: 0,
      createdAt: now,
      updatedAt: now,
      workspaceId: child.workspaceId,
      agentId: child.ownerAgentId,
      sessionId: child.sessionId,
      storeId: null,
      taskId: current.taskId,
      executionId: current.executionId,
      type: 'tool.unknown',
      data: { invocationId: 'uncertain-write' },
    };
  f.persistence.harness.put(uncertain, null);
  const blocked = await p.query('child.get', { parent: p.target, childId: child.childId });
  await expect(
    p.call('child.unload', {
      target: { ...ref(blocked), expectedRevision: blocked.revision },
      reason: 'must retain uncertainty',
    }),
  ).resolves.toMatchObject({ unloaded: true, historyRetained: true });
  expect(f.persistence.harness.get('journal', uncertain.id)).toMatchObject({
    type: 'tool.unknown',
  });
  f.persistence.harness.put(
    {
      ...uncertain,
      id: 'acceptance-resolved',
      type: 'tool.completed',
      createdAt: now + 1,
      updatedAt: now + 1,
      data: {
        invocationId: 'uncertain-write',
        resultReceipt: { valid: true, effect: 'committed' },
      },
    },
    null,
  );
  expect(f.persistence.harness.get('journal', 'acceptance-resolved')).toMatchObject({
    type: 'tool.completed',
  });
  const target = {
    workspaceId: child.workspaceId,
    agentId: child.ownerAgentId,
    sessionId: child.sessionId,
  };
  expect(await p.query('session.get', { target })).toMatchObject({ loaded: false, running: false });
  const transcript = await p.query('session.transcript', { target });
  expect(transcript.messages.length).toBeGreaterThan(0);
  expect(
    (
      await p.query('execution.list', {
        target: { ...target, taskId: current.taskId, executionId: current.executionId },
      })
    ).every((e: any) => e.status !== 'running'),
  ).toBe(true);
  await f.app.close();
  f.database.close();
  const reopened = f.open(false),
    status = await reopened.app.start(),
    q = wire(reopened.app, status.generation);
  const retained = await q.query('child.get', { parent: p.target, childId: child.childId });
  expect(retained).toMatchObject({ unloaded: true, parentSessionId: p.target.sessionId });
  expect((await q.query('session.transcript', { target })).messages).toEqual(transcript.messages);
  await expect(
    q.call('child.send', {
      target: { ...ref(retained), expectedRevision: retained.revision },
      text: 'must stay unloaded',
      mode: 'queue',
    }),
  ).rejects.toBeDefined();
});

it('returns a stopped child report through the parent model-visible tool result', async () => {
  let parentSession = '';
  let childTask = '';
  let parentCalls = 0;
  let modelResult: unknown;
  const f = await fixture([], {
    includeControlTools: true,
    createAgent: (options) =>
      createAgent({
        ...options,
        streamFn: (_model, context, request) => {
          const index = options.sessionId === parentSession && childTask ? parentCalls++ : -1;
          if (index === 1)
            modelResult = context.messages.find(
              (message) =>
                message.role === 'toolResult' && message.toolCallId === 'stopped-child-report',
            );
          const message =
            index === 0
              ? fauxAssistantMessage(
                  fauxToolCall(
                    'agent_task_read_report',
                    { taskId: childTask },
                    { id: 'stopped-child-report' },
                  ),
                  { stopReason: 'toolUse' },
                )
              : fauxAssistantMessage('done');
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          if (options.sessionId !== parentSession) {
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
          } else {
            stream.push({
              type: 'done',
              reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
              message,
            });
          }
          return stream;
        },
      }),
  });
  const p = await parent(f.app);
  parentSession = p.target.sessionId;
  const created = await p.call(
    'child.create',
    {
      parent: p.target,
      parentTaskId: null,
      expectedParentRevision: null,
      task: 'child work',
    },
    'report-child-create',
  );
  const child = created.child;
  await vi.waitFor(async () => {
    const session = await p.query('session.get', {
      target: {
        workspaceId: child.workspaceId,
        agentId: child.ownerAgentId,
        sessionId: child.sessionId,
      },
    });
    expect(session.running).toBe(true);
  });
  let latest: any;
  let current: any;
  await vi.waitFor(async () => {
    current = await p.query('task.get', {
      workspaceId: child.workspaceId,
      taskId: created.task.taskId,
    });
    latest = await p.query('child.get', { parent: p.target, childId: child.childId });
    expect(latest).toMatchObject({ currentTaskId: current.taskId, revision: current.revision });
  });
  // Child preparation can bump Task revision while the Session is running; re-read
  // the exact binding and retry the revision-checked stop with a fresh request id.
  let stopped = false;
  for (let attempt = 0; attempt < 10 && !stopped; attempt++) {
    current = await p.query('task.get', {
      workspaceId: child.workspaceId,
      taskId: created.task.taskId,
    });
    latest = await p.query('child.get', { parent: p.target, childId: child.childId });
    const target = {
      workspaceId: latest.workspaceId,
      childId: latest.childId,
      ownerAgentId: latest.ownerAgentId,
      sessionId: latest.sessionId,
      parentAgentId: latest.parentAgentId,
      parentSessionId: latest.parentSessionId,
      parentTaskId: latest.parentTaskId,
      expectedRevision: latest.revision,
    };
    try {
      await p.call(
        'child.stop',
        {
          target,
          taskId: current.taskId,
          executionId: current.executionId,
          expectedTaskRevision: current.revision,
          reason: 'stop test',
        },
        `report-child-stop-${attempt}`,
      );
      stopped = true;
    } catch (error) {
      if (
        (error as { code?: string }).code !== 'CHILD_BINDING_MISMATCH' &&
        (error as { code?: string }).code !== 'TASK_BINDING_MISMATCH'
      )
        throw error;
    }
  }
  expect(stopped).toBe(true);
  childTask = current.taskId;
  await p.call(
    'input.send',
    {
      target: p.target,
      mode: 'queue',
      text: 'Read the stopped child report.',
    },
    'report-parent-input',
  );
  await vi.waitFor(
    () => {
      expect(JSON.stringify(modelResult)).toContain(
        'The child work was stopped before it delivered a final report.',
      );
    },
    { timeout: 10_000 },
  );
  expect(modelResult).toMatchObject({
    role: 'toolResult',
    toolCallId: 'stopped-child-report',
    isError: false,
  });
});

it('runs trusted plugin contexts in the application registry and restores stable task version pins', async () => {
  const seen: unknown[] = [];
  const f = await fixture([
    {
      manifest: {
        protocol: 1,
        id: 'acceptance-plugin',
        version: '1.0.0',
        contexts: [{ id: 'acceptance-context', actionRef: 'context' }],
      },
      bindings: {
        actions: {},
        contexts: {
          context: async (context) => {
            seen.push(context.binding);
            return [];
          },
        },
      },
    },
  ]);
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'pin plugin', mode: 'queue' },
    'plugin-input',
  );
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
  const tasks = f.persistence.harness.list('task', { sessionId: p.target.sessionId });
  expect(tasks).toHaveLength(1);
  const pins = tasks[0]!.checkpoint.plugins;
  expect(pins).toEqual([
    { id: 'acceptance-plugin', version: '1.0.0', manifestHash: expect.any(String) },
  ]);
  expect(seen[0]).toMatchObject({ ...p.target, generation: p.generation });
  await f.app.close();
  const next = f.open();
  await next.app.start();
  expect(next.persistence.harness.get('task', tasks[0]!.id)?.checkpoint.plugins).toEqual(pins);
});

it('retains an unknown durable outcome when receipt persistence fails and forbids executing that request again', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const settle = vi.spyOn(f.persistence.requests, 'settle').mockImplementation(() => {
    throw new Error('injected SQLite receipt write failure');
  });
  const payload = {
    workspaceId: 'acceptance',
    parentAgentId: null,
    name: 'effect survived lost receipt',
  };
  expect(await p.response('identity.create', payload, 'lost-receipt')).toMatchObject({
    ok: false,
    error: { effect: 'unknown' },
  });
  settle.mockRestore();
  expect(f.persistence.requests.get('lost-receipt')).toMatchObject({
    status: 'pending',
    response: null,
  });
  expect(
    (await f.persistence.identities.list('acceptance')).filter((row) => row.name === payload.name),
  ).toHaveLength(1);
  await f.app.close();
  f.database.close();
  const next = f.open(),
    status = await next.app.start(),
    q = wire(next.app, status.generation);
  expect(
    await q.query('request.get', { requestId: 'lost-receipt', originalGeneration: p.generation }),
  ).toMatchObject({ status: 'pending', response: null });
  expect(await q.response('identity.create', payload, 'lost-receipt')).toMatchObject({
    ok: false,
    error: { code: 'REQUEST_ID_CONFLICT' },
  });
  expect(
    (await next.persistence.identities.list('acceptance')).filter(
      (row) => row.name === payload.name,
    ),
  ).toHaveLength(1);
});

it('delivers a parent message to the exact retained child once', async () => {
  const f = await fixture();
  await f.app.close();
  const next = f.open(),
    p = await parent(next.app);
  const { child } = await p.call('child.create', {
    parent: p.target,
    parentTaskId: null,
    expectedParentRevision: null,
    task: 'initial child work',
  });
  const target = {
    workspaceId: child.workspaceId,
    childId: child.childId,
    ownerAgentId: child.ownerAgentId,
    sessionId: child.sessionId,
    parentAgentId: child.parentAgentId,
    parentSessionId: child.parentSessionId,
    parentTaskId: child.parentTaskId,
  };
  const receipt = await p.call(
    'child.send',
    { target, text: 'exact parent follow up', mode: 'queue' },
    'parent-follow-up',
  );
  expect(receipt).toMatchObject({
    durable: true,
    target: { sessionId: child.sessionId, agentId: child.ownerAgentId },
    source: 'agent',
    sender: { agentId: p.target.agentId, sessionId: p.target.sessionId },
  });
  expect(
    await p.call(
      'child.send',
      { target, text: 'exact parent follow up', mode: 'queue' },
      'parent-follow-up',
    ),
  ).toEqual(receipt);
  await vi.waitFor(async () => {
    const transcript = await p.query('session.transcript', {
      target: {
        workspaceId: child.workspaceId,
        agentId: child.ownerAgentId,
        sessionId: child.sessionId,
      },
    });
    const content = JSON.stringify(transcript.messages.filter((m: any) => m.role === 'user'));
    expect(content.match(/exact parent follow up/g)).toHaveLength(1);
  });
});

it('rejects resumed work after an exact plugin manifest changes without replacing its old pins', async () => {
  const plugin = {
    manifest: {
      protocol: 1 as const,
      id: 'pinned-plugin',
      version: '1.0.0',
      contexts: [{ id: 'pinned-context', actionRef: 'context' }],
    },
    bindings: { actions: {}, contexts: { context: async () => [] } },
  };
  const f = await fixture([plugin]),
    p = await parent(f.app);
  await p.call('input.send', { target: p.target, text: 'interrupted pinned work', mode: 'queue' });
  await vi.waitFor(() =>
    expect(
      f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0]?.checkpoint.plugins,
    ).toBeDefined(),
  );
  const old = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0]!,
    pins = old.checkpoint.plugins;
  await f.app.close();
  // Fault injection: retain the interrupted checkpoint a crashed process would leave.
  // Normal application close correctly cancels work, so it cannot stand in for a crash.
  const cancelled = f.persistence.harness.get('task', old.id)!;
  f.persistence.harness.put(
    { ...cancelled, status: 'interrupted', revision: cancelled.revision + 1, failure: undefined },
    cancelled.revision,
  );
  f.database.close();
  const next = f.open(false, [
    {
      ...plugin,
      manifest: { ...plugin.manifest, contexts: [{ id: 'changed-context', actionRef: 'context' }] },
    },
  ]);
  const status = await next.app.start(),
    q = wire(next.app, status.generation);
  const task = await q.query('task.get', { workspaceId: 'acceptance', taskId: old.id });
  expect(task.status).toBe('interrupted');
  const resumed = await q.response('task.resume', {
    target: {
      ...p.target,
      taskId: task.taskId,
      executionId: task.executionId,
      expectedRevision: task.revision,
    },
  });
  const persisted = next.persistence.harness.get('task', old.id)!;
  expect(persisted.checkpoint.plugins).toEqual(pins);
  expect(resumed).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining('PLUGIN_ADOPTION_CHANGED') },
  });
  expect(persisted.status).toBe('interrupted');
  expect(
    next.persistence.harness
      .list('execution', { taskId: old.id })
      .every((row) => row.status !== 'running'),
  ).toBe(true);
});

it('pins consumer-defined context files, keeps Task content stable, and inspects read-only', async () => {
  const contextRoot = await mkdtemp(join(tmpdir(), 'miao-context-files-'));
  cleanup.push(async () => rm(contextRoot, { recursive: true, force: true }));
  const rules = join(contextRoot, 'RULES.md');
  await writeFile(rules, 'first rules');
  const f = await fixture([], {
    context: {
      discovery: {
        roots: [{ id: 'host', scope: 'host', path: contextRoot }],
        sources: [
          {
            id: 'rules',
            rootIds: ['host'],
            names: ['RULES.md'],
            discovery: 'root',
            assembly: 'instruction',
          },
        ],
      },
    },
  });
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'use the rules', mode: 'queue' },
    'context-first',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );

  const first = await p.query('context.inspect', { target: p.target });
  expect(first.state).toBe('prepared');
  expect(first.preparedTaskId).toBe(first.taskId);
  const pinnedFile = first.contextSources.files.find((file: any) => file.sourceId === 'rules');
  expect(pinnedFile).toMatchObject({ relativePath: 'RULES.md', status: 'included' });
  expect(first.totals).toMatchObject({
    files: 1,
    included: 1,
    skipped: 0,
    truncated: 0,
    estimatedTokens: 3,
  });
  expect(pinnedFile).not.toHaveProperty('content');
  const firstTask = await p.query('task.get', {
    workspaceId: p.target.workspaceId,
    taskId: first.taskId,
  });
  const withText = await p.query('context.inspect', { target: p.target, includeText: true });
  expect(
    withText.contextSources.files.find((file: any) => file.sourceId === 'rules')!.content,
  ).toBe('first rules');

  await writeFile(rules, 'second rules');
  const preview = await p.query('context.inspect', {
    target: p.target,
    preview: true,
    includeText: true,
  });
  expect(preview.state).toBe('preview');
  expect(preview.contextSources.files[0].content).toBe('second rules');
  expect(
    (await p.query('task.get', { workspaceId: p.target.workspaceId, taskId: first.taskId }))
      .revision,
  ).toBe(firstTask.revision);

  await p.call(
    'input.send',
    { target: p.target, text: 'use the new rules', mode: 'queue' },
    'context-second',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  const second = await p.query('context.inspect', { target: p.target, includeText: true });
  expect(second.taskId).not.toBe(first.taskId);
  expect(second.contextSources.files.find((file: any) => file.sourceId === 'rules')!.content).toBe(
    'second rules',
  );
  const old = await p.query('context.inspect', {
    target: p.target,
    taskId: first.taskId,
    includeText: true,
  });
  expect(old.contextSources.files.find((file: any) => file.sourceId === 'rules')!.content).toBe(
    'first rules',
  );

  const before = await p.query('task.get', {
    workspaceId: p.target.workspaceId,
    taskId: second.taskId,
  });
  await p.query('context.inspect', { target: p.target, includeText: true });
  expect(
    (await p.query('task.get', { workspaceId: p.target.workspaceId, taskId: second.taskId }))
      .revision,
  ).toBe(before.revision);

  const bound = opened.app.bindAuthenticatedCaller({
    kind: 'agent',
    agentId: p.target.agentId!,
    sessionId: p.target.sessionId,
  });
  const forbidden = await bound.handle({
    protocol: 1,
    kind: 'query',
    name: 'context.inspect',
    requestId: randomUUID(),
    generation: p.generation,
    payload: { target: p.target, preview: true },
  } as AgentServiceRequest);
  expect(forbidden).toMatchObject({ ok: false, error: { code: 'CONTEXT_INSPECT_FORBIDDEN' } });
});

it('assembles instruction and user-context roles and keeps replace-base outside the manifest', async () => {
  const contextRoot = await mkdtemp(join(tmpdir(), 'miao-context-roles-'));
  cleanup.push(async () => rm(contextRoot, { recursive: true, force: true }));
  await writeFile(join(contextRoot, 'RULES.md'), 'Follow the rules.');
  await writeFile(join(contextRoot, 'BASE.md'), 'Consumer base.');
  await writeFile(join(contextRoot, 'REF.md'), 'Reference material.');
  const f = await fixture([], {
    context: {
      discovery: {
        roots: [{ id: 'host', scope: 'host', path: contextRoot }],
        sources: [
          {
            id: 'rules',
            rootIds: ['host'],
            names: ['RULES.md'],
            discovery: 'root',
            assembly: 'instruction',
          },
          {
            id: 'base',
            rootIds: ['host'],
            names: ['BASE.md'],
            discovery: 'root',
            assembly: 'replace-base',
          },
          {
            id: 'ref',
            rootIds: ['host'],
            names: ['REF.md'],
            discovery: 'root',
            assembly: 'context',
          },
        ],
      },
    },
  });
  await f.app.close();
  f.database.close();
  const opened = f.open(false),
    p = await parent(opened.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'use all roles', mode: 'queue' },
    'context-roles',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  const inspection = await p.query('context.inspect', { target: p.target });
  expect(inspection.baseInstruction).toMatchObject({ sourceId: 'base', relativePath: 'BASE.md' });
  const fileSources = inspection.manifest.filter((entry: any) =>
    String(entry.providerId).startsWith('context-file:'),
  );
  expect(fileSources).toContainEqual(
    expect.objectContaining({ providerId: 'context-file:rules', kind: 'instruction' }),
  );
  expect(fileSources).toContainEqual(
    expect.objectContaining({ providerId: 'context-file:ref', kind: 'messages' }),
  );
  expect(fileSources.some((entry: any) => entry.providerId === 'context-file:base')).toBe(false);
  expect(inspection.hashes.system).toMatch(/^[a-f0-9]{64}$/);
});

it('keeps pinned context inspection exact after a real restart', async () => {
  const contextRoot = await mkdtemp(join(tmpdir(), 'miao-context-restart-'));
  cleanup.push(async () => rm(contextRoot, { recursive: true, force: true }));
  await writeFile(join(contextRoot, 'RULES.md'), 'durable rules');
  const f = await fixture([], {
    context: {
      discovery: {
        roots: [{ id: 'host', scope: 'host', path: contextRoot }],
        sources: [
          {
            id: 'rules',
            rootIds: ['host'],
            names: ['RULES.md'],
            discovery: 'root',
            assembly: 'instruction',
          },
        ],
      },
    },
  });
  await f.app.close();
  f.database.close();
  const first = f.open(false),
    p = await parent(first.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'durable inspection', mode: 'queue' },
    'context-restart',
  );
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target: p.target })).running).toBe(false),
  );
  const before = await p.query('context.inspect', { target: p.target, includeText: true });
  expect(before.taskId).toBeTruthy();
  await first.app.close();
  first.database.close();

  const reopened = f.open(false),
    r = await parent(reopened.app);
  const after = await r.query('context.inspect', {
    target: p.target,
    taskId: before.taskId,
    includeText: true,
  });
  expect(after).toMatchObject({
    state: 'persisted',
    taskId: before.taskId,
    executionId: before.executionId,
  });
  expect(after.contextSources.files[0].content).toBe('durable rules');
  await expect(
    r.query('context.inspect', { target: p.target, executionId: 'missing-execution' }),
  ).rejects.toMatchObject({ code: 'EXECUTION_BINDING_MISMATCH' });
});

// Real SQLite restarts plus a throttled faux stream: the bun default of 5s is too short.
it('inherits a parent Task pinned context in an independent child', async () => {
  const contextRoot = await mkdtemp(join(tmpdir(), 'miao-context-child-'));
  cleanup.push(async () => rm(contextRoot, { recursive: true, force: true }));
  await writeFile(join(contextRoot, 'RULES.md'), 'parent rules');
  const f = await fixture([], {
    context: {
      discovery: {
        roots: [{ id: 'host', scope: 'host', path: contextRoot }],
        sources: [
          {
            id: 'rules',
            rootIds: ['host'],
            names: ['RULES.md'],
            discovery: 'root',
            assembly: 'instruction',
          },
        ],
      },
    },
  });
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: `pin the parent ${'work '.repeat(80)}`, mode: 'queue' },
    'child-context-parent',
  );
  let parentTask: any;
  await vi.waitFor(
    async () => {
      const list = await p.query('task.list', { target: p.target });
      parentTask = list.items.find(
        (task: any) => task.status === 'running' || task.status === 'queued',
      );
      expect(parentTask).toBeTruthy();
    },
    { timeout: 5000 },
  );
  const parentInspection = await p.query('context.inspect', {
    target: p.target,
    taskId: parentTask.taskId,
    includeText: true,
  });
  const fresh = await p.query('task.get', {
    workspaceId: p.target.workspaceId,
    taskId: parentTask.taskId,
  });
  const created = await p.call(
    'child.create',
    {
      parent: p.target,
      parentTaskId: fresh.taskId,
      expectedParentRevision: fresh.revision,
      task: 'child work',
    },
    'child-context-create',
  );
  const child = created.child;
  const target = {
    workspaceId: child.workspaceId,
    agentId: child.ownerAgentId,
    sessionId: child.sessionId,
  };
  await vi.waitFor(
    async () => expect((await p.query('session.get', { target })).running).toBe(false),
    { timeout: 20_000 },
  );
  const inherited = await p.query('context.inspect', { target, includeText: true });
  expect(inherited.taskId).toBe(created.task.taskId);
  expect(inherited.contextSources.revision).toBe(parentInspection.contextSources.revision);
  expect(inherited.contextSources.files[0].content).toBe('parent rules');
  const parentAgain = await p.query('context.inspect', {
    target: p.target,
    taskId: parentInspection.taskId,
    includeText: true,
  });
  expect(parentAgain.contextSources.revision).toBe(parentInspection.contextSources.revision);
}, 20_000);

it('does not invent a preview when discovery is not configured', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  await expect(
    p.query('context.inspect', { target: p.target, preview: true }),
  ).rejects.toMatchObject({ code: 'CONTEXT_DISCOVERY_NOT_CONFIGURED' });
  const inspection = await p.query('context.inspect', { target: p.target });
  expect(inspection).toMatchObject({ state: 'none', taskId: null, contextSources: null });
});

it('fails Task preparation closed for an invalid discovery boundary', async () => {
  const contextRoot = await mkdtemp(join(tmpdir(), 'miao-context-invalid-'));
  cleanup.push(async () => rm(contextRoot, { recursive: true, force: true }));
  await writeFile(join(contextRoot, 'RULES.md'), 'rules');
  const f = await fixture([], {
    context: {
      discovery: {
        roots: [{ id: 'host', scope: 'host', path: contextRoot }],
        sources: [
          {
            id: 'rules',
            rootIds: ['host'],
            names: ['RULES.md'],
            discovery: 'parents',
            boundary: join(contextRoot, 'missing-boundary'),
            assembly: 'instruction',
          },
        ],
      },
    },
  });
  const p = await parent(f.app);
  await expect(
    p.call(
      'input.send',
      { target: p.target, text: 'must fail before model', mode: 'queue' },
      'context-invalid',
    ),
  ).rejects.toMatchObject({ code: 'HARNESS_CONFIGURATION_ERROR' });
  const tasks = f.persistence.harness.list('task', { sessionId: p.target.sessionId });
  expect(tasks[0]?.checkpoint.harnessPreparationError).toMatchObject({
    issue: 'CONTEXT_DISCOVERY_BOUNDARY_INVALID',
  });
  expect(f.persistence.harness.list('execution', { taskId: tasks[0]!.id })).toEqual([]);
});

it('exposes the exact temporary parent only as Host policy context', async () => {
  const identities: Array<{
    agentId: string | null;
    temporaryParent?: { agentId: string; sessionId: string };
  }> = [];
  const f = await fixture([], {
    harnessAssembly: {
      toolPolicy: (_name, identity) => {
        identities.push({ agentId: identity.agentId, temporaryParent: identity.temporaryParent });
        return {};
      },
    },
  });
  const p = await parent(f.app);
  const created = await p.call(
    'child.create',
    { parent: p.target, parentTaskId: null, expectedParentRevision: null, task: 'child work' },
    'child-policy',
  );
  await vi.waitFor(() =>
    expect(identities).toContainEqual({
      agentId: created.child.ownerAgentId,
      temporaryParent: { agentId: p.target.agentId, sessionId: p.target.sessionId },
    }),
  );
});

it('renames a permanent identity using its current revision and rejects stale or conflicting requests', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const created = await p.call(
    'identity.create',
    { workspaceId: p.target.workspaceId, parentAgentId: p.target.agentId, name: 'Miao' },
    'identity-for-rename',
  );
  const input = {
    workspaceId: p.target.workspaceId,
    agentId: created.identity.agentId,
    expectedRevision: created.identity.revision,
    name: 'Renamed',
  };
  const changed = await p.call('identity.rename', input, 'rename-one');
  expect(changed.identity).toMatchObject({
    agentId: created.identity.agentId,
    name: 'Renamed',
    revision: created.identity.revision + 1,
  });
  expect(await p.call('identity.rename', input, 'rename-one')).toEqual(changed);
  expect(
    await p.response('identity.rename', { ...input, name: 'Other' }, 'rename-one'),
  ).toMatchObject({ ok: false, error: { code: 'REQUEST_ID_CONFLICT' } });
  expect(await p.response('identity.rename', input, 'rename-stale')).toMatchObject({ ok: false });
});

it('binds an idle permanent identity once and refuses to bind while its Session is running', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const first = await p.call(
    'identity.create',
    { workspaceId: p.target.workspaceId, parentAgentId: p.target.agentId, name: 'First' },
    'bind-first',
  );
  const input = {
    workspaceId: p.target.workspaceId,
    agentId: first.identity.agentId,
    expectedRevision: first.identity.revision,
    bindingId: 'store-a',
  };
  const bound = await p.call('identity.bind', input, 'bind-identity');
  expect(bound.identity).toMatchObject({
    agentId: first.identity.agentId,
    bindingId: 'store-a',
    revision: first.identity.revision + 1,
  });
  expect(await p.call('identity.bind', input, 'bind-identity')).toEqual(bound);
  expect(
    await p.response('identity.bind', { ...input, bindingId: 'other' }, 'bind-identity'),
  ).toMatchObject({ ok: false, error: { code: 'REQUEST_ID_CONFLICT' } });
  const second = await p.call(
    'identity.create',
    { workspaceId: p.target.workspaceId, parentAgentId: p.target.agentId, name: 'Busy' },
    'bind-busy-identity',
  );
  const session = await p.call(
    'session.create',
    { workspaceId: p.target.workspaceId, agentId: second.identity.agentId },
    'bind-busy-session',
  );
  const target = {
    workspaceId: p.target.workspaceId,
    agentId: second.identity.agentId,
    sessionId: session.session.sessionId,
  };
  await p.call('input.send', { target, mode: 'queue', text: 'Keep working.' }, 'bind-busy-input');
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target })).running).toBe(true),
  );
  const rejected = await p.response(
    'identity.bind',
    {
      workspaceId: target.workspaceId,
      agentId: target.agentId,
      expectedRevision: second.identity.revision,
      bindingId: 'store-b',
    },
    'bind-while-busy',
  );
  expect(rejected).toMatchObject({ ok: true, result: { outcome: 'not_applied', reason: 'busy' } });
  expect(
    await p.query('identity.get', { workspaceId: target.workspaceId, agentId: target.agentId }),
  ).toMatchObject({ bindingId: null });
});

it('refuses to pause active work and rejects input for an idle paused identity', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const created = await p.call(
    'identity.create',
    { workspaceId: p.target.workspaceId, parentAgentId: p.target.agentId, name: 'Pause gate' },
    'pause-gate-identity',
  );
  const session = await p.call(
    'session.create',
    { workspaceId: p.target.workspaceId, agentId: created.identity.agentId },
    'pause-gate-session',
  );
  const target = {
    workspaceId: p.target.workspaceId,
    agentId: created.identity.agentId,
    sessionId: session.session.sessionId,
  };
  const agentCaller = f.app.bindAuthenticatedCaller({
    kind: 'agent',
    agentId: p.target.agentId!,
    sessionId: p.target.sessionId,
  });
  expect(
    await agentCaller.handle({
      protocol: 1,
      kind: 'command',
      name: 'identity.set-status',
      requestId: 'pause-gate-agent',
      generation: p.generation,
      payload: {
        workspaceId: target.workspaceId,
        agentId: target.agentId,
        status: 'paused',
        expectedRevision: created.identity.revision,
      },
    }),
  ).toMatchObject({ ok: false, error: { code: 'AGENT_IDENTITY_CHANGE_FORBIDDEN' } });
  const paused = await p.call(
    'identity.set-status',
    {
      workspaceId: target.workspaceId,
      agentId: target.agentId,
      status: 'paused',
      expectedRevision: created.identity.revision,
    },
    'pause-gate-pause',
  );
  expect(paused.identity.status).toBe('paused');
  expect(
    await p.response(
      'input.send',
      { target, mode: 'queue', text: 'Must not start' },
      'pause-gate-blocked',
    ),
  ).toMatchObject({ ok: false, error: { code: 'IDENTITY_BINDING_MISMATCH' } });
  expect(
    await p.response('input.resume', { target, expectedRevision: 0 }, 'pause-gate-resume-blocked'),
  ).toMatchObject({ ok: false, error: { code: 'IDENTITY_BINDING_MISMATCH' } });
  const active = await p.call(
    'identity.set-status',
    {
      workspaceId: target.workspaceId,
      agentId: target.agentId,
      status: 'active',
      expectedRevision: paused.identity.revision,
    },
    'pause-gate-resume',
  );
  expect(active.identity.status).toBe('active');
  await p.call('input.send', { target, mode: 'queue', text: 'Working' }, 'pause-gate-input');
  await vi.waitFor(async () =>
    expect((await p.query('session.get', { target })).running).toBe(true),
  );
  expect(
    await p.response(
      'identity.set-status',
      {
        workspaceId: target.workspaceId,
        agentId: target.agentId,
        status: 'paused',
        expectedRevision: active.identity.revision,
      },
      'pause-gate-busy',
    ),
  ).toMatchObject({ ok: false, error: { code: 'AGENT_BUSY' } });
  expect(
    await p.query('identity.get', { workspaceId: target.workspaceId, agentId: target.agentId }),
  ).toMatchObject({ status: 'active' });
});

it('does not admit input while an identity binding holds the Session maintenance gate', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const created = await p.call(
    'identity.create',
    { workspaceId: p.target.workspaceId, parentAgentId: p.target.agentId, name: 'Gate' },
    'binding-gate-identity',
  );
  const session = await p.call(
    'session.create',
    { workspaceId: p.target.workspaceId, agentId: created.identity.agentId },
    'binding-gate-session',
  );
  const target = {
    workspaceId: p.target.workspaceId,
    agentId: created.identity.agentId,
    sessionId: session.session.sessionId,
  };
  const original = f.persistence.identities.get.bind(f.persistence.identities);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = vi
    .spyOn(f.persistence.identities, 'get')
    .mockImplementationOnce(original)
    .mockImplementationOnce(async (id) => {
      enter();
      await held;
      return original(id);
    });
  try {
    const binding = p.call(
      'identity.bind',
      {
        workspaceId: target.workspaceId,
        agentId: target.agentId,
        expectedRevision: created.identity.revision,
        bindingId: 'binding-gate-store',
      },
      'binding-gate',
    );
    await entered;
    let delivered = false;
    const send = p
      .call('input.send', { target, mode: 'queue', text: 'After binding.' }, 'binding-gate-input')
      .then((value) => {
        delivered = true;
        return value;
      });
    await vi.waitFor(async () =>
      expect(
        await p.query('request.get', {
          requestId: 'binding-gate-input',
          originalGeneration: p.generation,
        }),
      ).toMatchObject({ status: 'pending' }),
    );
    expect(delivered).toBe(false);
    release();
    expect((await binding).identity.bindingId).toBe('binding-gate-store');
    await send;
    expect(delivered).toBe(true);
  } finally {
    release();
    spy.mockRestore();
  }
});

it('serializes Session creation against an in-flight identity binding', async () => {
  const f = await fixture(),
    p = await parent(f.app);
  const created = await p.call(
    'identity.create',
    { workspaceId: p.target.workspaceId, parentAgentId: p.target.agentId, name: 'Gate' },
    'creation-gate-identity',
  );
  const original = f.persistence.identities.get.bind(f.persistence.identities);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
      enter = resolve;
    }),
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  const spy = vi
    .spyOn(f.persistence.identities, 'get')
    .mockImplementationOnce(original)
    .mockImplementationOnce(async (id) => {
      enter();
      await held;
      return original(id);
    });
  try {
    const binding = p.call(
      'identity.bind',
      {
        workspaceId: p.target.workspaceId,
        agentId: created.identity.agentId,
        expectedRevision: created.identity.revision,
        bindingId: 'creation-gate-store',
      },
      'creation-gate-bind',
    );
    await entered;
    let completed = false;
    const session = p
      .call(
        'session.create',
        { workspaceId: p.target.workspaceId, agentId: created.identity.agentId },
        'creation-gate-session',
      )
      .then((value) => {
        completed = true;
        return value;
      });
    await vi.waitFor(async () =>
      expect(
        await p.query('request.get', {
          requestId: 'creation-gate-session',
          originalGeneration: p.generation,
        }),
      ).toMatchObject({ status: 'pending' }),
    );
    expect(completed).toBe(false);
    release();
    expect((await binding).identity.bindingId).toBe('creation-gate-store');
    expect((await session).session.agentId).toBe(created.identity.agentId);
  } finally {
    release();
    spy.mockRestore();
  }
});

it('counts every execution of a long-lived Task when it reports drain', async () => {
  const f = await fixture();
  const p = await parent(f.app);
  await p.call('input.send', { target: p.target, text: 'Long work', mode: 'queue' }, 'many-input');
  let task: any;
  await vi.waitFor(() => {
    task = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
    expect(task).toBeDefined();
  });
  const execution = f.persistence.harness.list('execution', { taskId: task.id })[0]!;
  const at = Date.now();
  for (let index = 0; index < 100; index++)
    f.persistence.harness.put(
      {
        ...execution,
        id: `${task.id}:execution:settled-${index}`,
        createdAt: at + index,
        updatedAt: at + index,
        status: 'succeeded',
      },
      null,
    );
  // Records are ordered by createdAt, so this one is the 102nd and must survive a first-page read.
  f.persistence.harness.put(
    {
      ...execution,
      id: `${task.id}:execution:still-active`,
      createdAt: at + 1000,
      updatedAt: at + 1000,
      status: 'waiting_owner',
    },
    null,
  );
  const current = await p.query('task.get', { workspaceId: p.target.workspaceId, taskId: task.id });
  const receipt = await p.call(
    'task.stop',
    {
      target: {
        ...p.target,
        taskId: task.id,
        executionId: current.executionId,
        expectedRevision: current.revision,
      },
      reason: 'stop long work',
    },
    'stop-many',
  );
  expect(receipt.activeExecutions).toBeGreaterThanOrEqual(1);
  expect(receipt.drained).toBe(false);
}, 20000);

it('reports the unconfirmed effects of the whole stopped tree, not only the root Task', async () => {
  const f = await fixture();
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, text: 'Parent work', mode: 'queue' },
    'tree-input',
  );
  let parentTask: any;
  await vi.waitFor(() => {
    parentTask = f.persistence.harness.list('task', { sessionId: p.target.sessionId })[0];
    expect(parentTask).toBeDefined();
  });
  const child = {
    ...parentTask,
    id: `${parentTask.id}:child`,
    parentTaskId: parentTask.id,
    status: 'succeeded' as const,
    revision: 0,
  };
  f.persistence.harness.put(child, null);
  const at = Date.now();
  f.persistence.harness.put(
    {
      kind: 'journal' as const,
      id: 'child-unknown-start',
      revision: 0,
      createdAt: at,
      updatedAt: at,
      workspaceId: child.workspaceId,
      agentId: child.agentId,
      sessionId: child.sessionId,
      storeId: null,
      taskId: child.id,
      executionId: `${child.id}:execution:child`,
      type: 'tool.started',
      data: { invocationId: 'child-write', toolName: 'wr_run', effect: 'write', contract: null },
    },
    null,
  );
  // The unknown lives only in the child Task; the root Task has no unconfirmed effect of its own.
  expect(
    f.persistence.harness
      .list('journal', { taskId: parentTask.id })
      .some((row: any) => row.data.invocationId === 'child-write'),
  ).toBe(false);
  const current = await p.query('task.get', {
    workspaceId: p.target.workspaceId,
    taskId: parentTask.id,
  });
  const receipt = await p.call(
    'task.stop',
    {
      target: {
        ...p.target,
        taskId: parentTask.id,
        executionId: current.executionId,
        expectedRevision: current.revision,
      },
      reason: 'stop tree',
    },
    'stop-tree',
  );
  expect(receipt.unsettled).toBe(1);
  expect(receipt.unresolvedEffects).toMatchObject([{ invocationId: 'child-write' }]);
}, 20000);

it('closes the turn and runs the next queued input even when result publication fails', async () => {
  const f = await fixture([], {
    includeControlTools: true,
    createAgent: (options) => {
      let calls = 0;
      return createAgent({
        ...options,
        streamFn: () => {
          const message =
            calls++ === 0
              ? fauxAssistantMessage(
                  fauxToolCall(
                    'present_result',
                    { title: 'Result', summary: 'A result', html: '<p>hello</p>', sources: [] },
                    { id: 'lost-result' },
                  ),
                  { stopReason: 'toolUse' },
                )
              : fauxAssistantMessage('done');
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          stream.push({
            type: 'done',
            reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
            message,
          });
          return stream;
        },
      });
    },
  });
  // Every result write fails, as a full or locked result table would.
  const sessions = f.persistence.sessions;
  sessions.saveInlineResult = async () => {
    throw new Error('result store unavailable');
  };
  const p = await parent(f.app);
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'Show a result' },
    'lost-result-input',
  );
  await p.call(
    'input.send',
    { target: p.target, mode: 'queue', text: 'Then do this' },
    'next-input',
  );
  // The queued input behind the failed publication must still run; the alternative is a
  // queue that never advances because one result could not be saved.
  await vi.waitFor(
    async () => {
      const pending = (await p.query('input.get', { target: p.target })).pending;
      expect(pending).toEqual([]);
    },
    { timeout: 10_000 },
  );
  const transcript = (await p.query('session.transcript', { target: p.target, limit: 50 }))
    .messages;
  // Reaching here at all means the queue advanced past the input whose result failed to save.
  expect(transcript.length).toBeGreaterThan(0);
});
