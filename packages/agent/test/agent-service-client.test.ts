import { expect, it, vi } from './vitest-compat';
import { AgentServiceClient } from '../src/client/agent-service-client';
import type { AgentServiceRequest, AgentServiceTransport } from '../src/contracts/agent-service';

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
function reply(request: AgentServiceRequest, result: unknown, generation = 'generation-1') {
  return {
    protocol: 1,
    kind: 'response',
    operation: request.kind,
    name: request.name,
    requestId: request.requestId,
    generation,
    ok: true,
    result,
  };
}
const identity = {
  agentId: 'agent',
  workspaceId: 'workspace',
  parentAgentId: null,
  name: 'Agent',
  status: 'active',
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};
const create = { workspaceId: 'workspace', parentAgentId: null, name: 'Agent' };

it('queries an old generation outcome through a new service without replaying that command', async () => {
  let original!: AgentServiceRequest;
  const request = vi.fn(async (input: AgentServiceRequest) => {
    if (input.name === 'identity.create') {
      original = input;
      throw new Error('Disconnected');
    }
    if (input.name === 'service.start')
      return reply(
        input,
        {
          generation: 'generation-2',
          state: 'ready',
          revision: 1,
          recoveryCompleted: true,
          admissionOpen: true,
        },
        'generation-2',
      );
    const confirmed = reply(original, {
      requestId: original.requestId,
      generation: 'generation-1',
      durable: true,
      identity,
    });
    return reply(
      input,
      {
        requestId: original.requestId,
        generation: 'generation-1',
        name: original.name,
        status: 'confirmed',
        revision: 1,
        response: confirmed,
      },
      'generation-2',
    );
  });
  const client = new AgentServiceClient({ request }, { generation: 'generation-1' });
  await expect(client.command('identity.create', create, 'old-command')).rejects.toMatchObject({
    outcomeUnknown: true,
  });
  await client.command('service.start', {}, 'new-handshake');
  await expect(client.reconcile('old-command', 'read-old')).resolves.toMatchObject({
    generation: 'generation-1',
    ok: true,
  });
  expect(request.mock.calls.filter(([input]) => input.name === 'identity.create')).toHaveLength(1);
  expect(request.mock.calls.at(-1)?.[0]).toMatchObject({
    generation: 'generation-2',
    payload: { originalGeneration: 'generation-1' },
  });
});

it('shares the exact command attempt, freezes its snapshot, and refuses changed content under the same requestId', async () => {
  const response = pending<unknown>();
  let sent!: AgentServiceRequest;
  const request = vi.fn(async (input: AgentServiceRequest) => {
    sent = input;
    return response.promise;
  });
  const client = new AgentServiceClient({ request }, { generation: 'generation-1' });
  const first = client.command('identity.create', create, 'create-one');
  const duplicate = client.command('identity.create', { ...create }, 'create-one');
  await Promise.resolve();
  expect(request).toHaveBeenCalledOnce();
  await expect(
    client.command('identity.create', { ...create, name: 'Different' }, 'create-one'),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_REQUEST_ID_CONFLICT' });
  response.resolve(
    reply(sent, { requestId: sent.requestId, generation: 'generation-1', durable: true, identity }),
  );
  const [left, right] = await Promise.all([first, duplicate]);
  expect(left).toBe(right);
  expect(Object.isFrozen(left.identity)).toBe(true);
});

it('keeps a lost command acknowledgement unknown and reconciles its record without dispatching it twice', async () => {
  let original!: AgentServiceRequest;
  const request = vi.fn(async (input: AgentServiceRequest) => {
    if (input.kind === 'command') {
      original = input;
      throw new Error('private transport details');
    }
    const confirmed = reply(original, {
      requestId: original.requestId,
      generation: 'generation-1',
      durable: true,
      identity,
    });
    return reply(input, {
      requestId: original.requestId,
      generation: 'generation-1',
      name: original.name,
      status: 'confirmed',
      revision: 1,
      response: confirmed,
    });
  });
  const client = new AgentServiceClient({ request }, { generation: 'generation-1' });
  await expect(client.command('identity.create', create, 'lost')).rejects.toMatchObject({
    code: 'AGENT_SERVICE_OUTCOME_UNKNOWN',
    outcomeUnknown: true,
  });
  await expect(client.command('identity.create', create, 'lost')).rejects.toMatchObject({
    outcomeUnknown: true,
  });
  expect(request).toHaveBeenCalledOnce();
  await expect(client.reconcile('lost', 'lookup')).resolves.toMatchObject({ ok: true });
  await expect(client.command('identity.create', create, 'lost')).resolves.toMatchObject({
    identity,
  });
  expect(request).toHaveBeenCalledTimes(2);
});

it('does not turn an aborted wait or a task notification into persisted cancellation or command completion', async () => {
  const response = pending<unknown>();
  let sent!: AgentServiceRequest;
  let notify!: (value: unknown) => void;
  const request = vi.fn(async (input: AgentServiceRequest) => {
    sent = input;
    return response.promise;
  });
  const transport: AgentServiceTransport = {
    request,
    subscribe: (_input, listener) => {
      notify = listener;
      return () => {};
    },
  };
  const client = new AgentServiceClient(transport, { generation: 'generation-1' });
  const observer = vi.fn();
  client.subscribe(observer);
  const abort = new AbortController();
  const waiting = client.command('identity.create', create, 'waiting', { signal: abort.signal });
  await Promise.resolve();
  abort.abort();
  await expect(waiting).rejects.toMatchObject({ outcomeUnknown: true });
  notify({
    protocol: 1,
    kind: 'event',
    generation: 'generation-1',
    sequence: 1,
    name: 'task.changed',
    payload: { status: 'succeeded' },
  });
  expect(observer).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  response.resolve(
    reply(sent, { requestId: sent.requestId, generation: 'generation-1', durable: true, identity }),
  );
  await expect(client.command('identity.create', create, 'waiting')).resolves.toMatchObject({
    identity,
  });
});

it('rejects stale responses without adopting their generation', async () => {
  const client = new AgentServiceClient(
    { request: async (request) => reply(request, null, 'old-generation') },
    { generation: 'generation-1' },
  );
  await expect(
    client.query('identity.get', { workspaceId: 'workspace', agentId: 'agent' }, 'lookup'),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_GENERATION_MISMATCH' });
  expect(client.generation).toBe('generation-1');
});

it('requires a matching durable stop acknowledgement and the exact requested execution binding', async () => {
  const target = {
    workspaceId: 'workspace',
    agentId: 'agent',
    sessionId: 'session',
    taskId: 'task',
    executionId: 'execution',
    expectedRevision: 3,
  };
  const client = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          requestId: request.requestId,
          generation: 'generation-1',
          durable: true,
          target: { ...target, executionId: 'different' },
          revision: 4,
          admissionClosed: true,
          drained: true,
          unresolvedEffects: [],
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(client.stopTask('stop', { target, reason: 'Stop the task' })).rejects.toMatchObject({
    outcomeUnknown: true,
    code: 'AGENT_SERVICE_PROTOCOL_INVALID',
  });
});

it('rejects input associations with a different Session or original generation', async () => {
  const target = { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session' };
  const client = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          requestId: 'send',
          originalGeneration: 'old',
          target: { ...target, sessionId: 'other' },
          inputId: 'input',
          requestStatus: 'confirmed',
          state: 'associated',
          task: { ...target, taskId: 'task' },
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(
    client.query(
      'input.task.get',
      { target, requestId: 'send', originalGeneration: 'old' },
      'query',
    ),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_PROTOCOL_INVALID' });
});

it('validates input dispatch recovery facts without treating an older absent field as empty', async () => {
  const target = { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session' };
  const snapshot = { ...target, revision: 1, paused: null, writeInFlight: false, pending: [] };
  const old = new AgentServiceClient(
    { request: async (request) => reply(request, snapshot) },
    { generation: 'generation-1' },
  );
  expect((await old.query('input.get', { target }, 'old')).recovery).toBeUndefined();
  const invalid = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          ...snapshot,
          recovery: { dispatchInputIds: ['same', 'same'], heldOwnerAnswerInputIds: [] },
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(invalid.query('input.get', { target }, 'invalid')).rejects.toMatchObject({
    code: 'AGENT_SERVICE_PROTOCOL_INVALID',
  });
});

it('preserves absent or unknown session binding evidence and rejects invalid values', async () => {
  const target = { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session' };
  const item = {
    inputId: 'i',
    requestId: 'r',
    text: 'x',
    source: 'owner',
    kind: 'queue',
    createdAt: 1,
    updatedAt: 1,
    runId: null,
    senderAgentId: null,
    senderSessionId: null,
    sender: null,
  };
  const get = (entry: object) =>
    new AgentServiceClient(
      {
        request: async (request) =>
          reply(request, {
            ...target,
            revision: 1,
            paused: null,
            writeInFlight: false,
            pending: [entry],
          }),
      },
      { generation: 'generation-1' },
    ).query('input.get', { target }, 'read');
  expect((await get(item)).pending[0]!.sessionBound).toBeUndefined();
  for (const sessionBound of [true, false, null])
    expect((await get({ ...item, sessionBound })).pending[0]!.sessionBound).toBe(sessionBound);
  await expect(get({ ...item, sessionBound: 'false' })).rejects.toMatchObject({
    code: 'AGENT_SERVICE_PROTOCOL_INVALID',
  });
});

it('keeps omitted routing evidence unknown and rejects a partial or contradictory set', async () => {
  const target = { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session' };
  const base = { ...target, revision: 1, paused: null, writeInFlight: false, pending: [] };
  const get = async (snapshot: unknown) =>
    new AgentServiceClient(
      { request: async (request) => reply(request, snapshot) },
      { generation: 'generation-1' },
    ).query('input.get', { target }, 'routing');
  // An older service omits all routing evidence; the client must read it as unknown, not as
  // "this Session, no migration".
  const absent = await get(base);
  expect(absent.deliveryTarget).toBeUndefined();
  expect(absent.transfer).toBeUndefined();
  expect(absent.migrationHolds).toBeUndefined();
  const current = { deliveryTarget: target, transfer: { status: 'current', requestId: null } };
  await expect(get({ ...base, ...current, migrationHolds: ['gate'] })).resolves.toMatchObject({
    migrationHolds: ['gate'],
  });
  await expect(get({ ...base, ...current, migrationHolds: undefined })).rejects.toMatchObject({
    code: 'AGENT_SERVICE_PROTOCOL_INVALID',
  });
  await expect(get({ ...base, ...current, transfer: undefined })).rejects.toMatchObject({
    code: 'AGENT_SERVICE_PROTOCOL_INVALID',
  });
  await expect(
    get({
      ...base,
      deliveryTarget: { ...target, sessionId: 'other' },
      transfer: { status: 'current', requestId: null },
      migrationHolds: [],
    }),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_PROTOCOL_INVALID' });
});

it('refuses an unknown transfer status because unknown routing is expressed by absent fields', async () => {
  const target = { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session' };
  const client = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          requestId: 'send',
          originalGeneration: 'generation-1',
          target,
          deliveryTarget: target,
          transfer: { status: 'unknown', requestId: null },
          inputId: 'input',
          requestStatus: 'confirmed',
          state: 'unknown',
          task: null,
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(
    client.query(
      'input.task.get',
      { target, requestId: 'send', originalGeneration: 'generation-1' },
      'unknown-status',
    ),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_PROTOCOL_INVALID' });
});

it('validates that a durable input receipt keeps its identity and only uses a safe queue redirect', async () => {
  const target = { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session' };
  const client = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          requestId: request.requestId,
          generation: 'generation-1',
          durable: true,
          target,
          inputId: 'input',
          applied: 'queue',
          source: 'owner',
          sender: null,
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(
    client.command('input.send', { target, text: 'message', mode: 'interrupt' }, 'redirect'),
  ).resolves.toMatchObject({ inputId: 'input', applied: 'queue' });
  const invalid = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          requestId: request.requestId,
          generation: 'generation-1',
          durable: true,
          target,
          inputId: '',
          applied: 'steer',
          source: 'owner',
          sender: null,
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(
    invalid.command('input.send', { target, text: 'message', mode: 'queue' }, 'invalid'),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_PROTOCOL_INVALID' });
});

it('rejects cancellation receipts and sender snapshots that do not match their bindings', async () => {
  const target = { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session' };
  const cancel = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          requestId: request.requestId,
          generation: 'generation-1',
          durable: true,
          target,
          inputId: 'different',
          expectedRevision: 4,
          revision: 5,
          outcome: 'cancelled',
          taskId: null,
          batchInputIds: [],
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(
    cancel.command('input.cancel', { target, inputId: 'input', expectedRevision: 4 }, 'cancel'),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_PROTOCOL_INVALID' });
  const input = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          ...target,
          revision: 1,
          paused: null,
          writeInFlight: false,
          pending: [
            {
              inputId: 'i',
              requestId: 'r',
              text: 'x',
              source: 'host',
              senderAgentId: null,
              senderSessionId: null,
              sender: { agentId: 'forged', sessionId: 'session' },
            },
          ],
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(input.query('input.get', { target }, 'get')).rejects.toMatchObject({
    code: 'AGENT_SERVICE_PROTOCOL_INVALID',
  });
});

it('rejects not_applied invocation claims without a bound pre-dispatch proof', async () => {
  const target = {
    workspaceId: 'workspace',
    agentId: 'agent',
    sessionId: 'session',
    taskId: 'task',
    executionId: 'execution',
  };
  const client = new AgentServiceClient(
    {
      request: async (request) =>
        reply(request, {
          items: [
            {
              ...target,
              invocationId: 'call',
              processGeneration: 'generation-1',
              toolName: 'write_item',
              effectClass: 'write',
              pluginId: 'plugin',
              pluginVersion: '1',
              implementationHash: null,
              manifestHash: 'a'.repeat(64),
              actionRef: 'write',
              toolSchemaVersion: '1',
              inputSchemaFingerprint: 'b'.repeat(64),
              resultSchemaId: 'plugin.result',
              resultVersion: 1,
              state: 'not_applied',
              effect: 'not_applied',
              resultStatus: 'failed',
              receipt: null,
              lateResponse: false,
              startedAt: 1,
              settledAt: 2,
            },
          ],
          nextCursor: null,
        }),
    },
    { generation: 'generation-1' },
  );
  await expect(client.query('execution.invocations', { target }, 'query')).rejects.toMatchObject({
    code: 'AGENT_SERVICE_PROTOCOL_INVALID',
  });
});

it('does not let an older bootstrap reply replace a later service generation', async () => {
  const first = pending<unknown>(),
    second = pending<unknown>();
  const sent: AgentServiceRequest[] = [];
  const client = new AgentServiceClient({
    request: async (request) => {
      sent.push(request);
      return request.requestId === 'first' ? first.promise : second.promise;
    },
  });
  const oldStart = client.start('first'),
    newStart = client.start('second');
  await Promise.resolve();
  const status = { state: 'ready', revision: 1, recoveryCompleted: true, admissionOpen: true };
  second.resolve(
    reply(
      sent.find((request) => request.requestId === 'second')!,
      { ...status, generation: 'new' },
      'new',
    ),
  );
  await newStart;
  first.resolve(
    reply(
      sent.find((request) => request.requestId === 'first')!,
      { ...status, generation: 'old' },
      'old',
    ),
  );
  await expect(oldStart).rejects.toMatchObject({ code: 'AGENT_SERVICE_GENERATION_MISMATCH' });
  expect(client.generation).toBe('new');
});

it('validates context inspection payloads and never accepts file text unless requested', async () => {
  const target = { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session' };
  const file = {
    sourceId: 'rules',
    rootId: 'host',
    relativePath: 'RULES.md',
    matchedName: 'RULES.md',
    assembly: 'instruction',
    order: 0,
    status: 'included',
    reason: null,
    contentHash: 'a'.repeat(64),
    bytes: 4,
    originalBytes: 4,
    estimatedTokens: 1,
  };
  const inspection = (withText: boolean) => ({
    ...target,
    taskId: 'task',
    executionId: 'execution',
    state: 'pinned',
    preparedAt: null,
    preparedTaskId: null,
    preparedExecutionId: null,
    note: null,
    model: { providerId: 'p', modelId: 'm' },
    policy: null,
    budget: null,
    hashes: {
      model: null,
      sources: null,
      system: null,
      tools: null,
      transcript: null,
      context: null,
      contextSources: 'b'.repeat(64),
    },
    manifest: [],
    sources: [],
    contextSources: {
      revision: 'b'.repeat(64),
      sources: [],
      files: [{ ...file, ...(withText ? { content: 'text' } : {}) }],
    },
    totals: { files: 1, included: 1, skipped: 0, truncated: 0, bytes: 4, estimatedTokens: 1 },
    baseInstruction: null,
    projection: null,
  });
  const withText = new AgentServiceClient(
    { request: async (request) => reply(request, inspection(true)) },
    { generation: 'generation-1' },
  );
  await expect(
    withText.inspectContext(target, 'inspect-text', { includeText: false }),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_PROTOCOL_INVALID' });
  const redacted = new AgentServiceClient(
    { request: async (request) => reply(request, inspection(false)) },
    { generation: 'generation-1' },
  );
  await expect(redacted.inspectContext(target, 'inspect-redacted')).resolves.toMatchObject({
    taskId: 'task',
    state: 'pinned',
  });
  const allowed = new AgentServiceClient(
    { request: async (request) => reply(request, inspection(true)) },
    { generation: 'generation-1' },
  );
  await expect(
    allowed.inspectContext(target, 'inspect-allowed', { includeText: true }),
  ).resolves.toMatchObject({ contextSources: { files: [{ content: 'text' }] } });
});

it('releases a completed read-only query while keeping only its identity digest', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const request = vi.fn(async (input: AgentServiceRequest) => {
    await gate;
    return reply(input, identity);
  });
  const client = new AgentServiceClient({ request }, { generation: 'generation-1' });
  const payload = { workspaceId: 'workspace', agentId: 'agent' };
  const first = client.query('identity.get', payload, 'refreshable-read');
  const duplicate = client.query('identity.get', { ...payload }, 'refreshable-read');
  await Promise.resolve();
  expect(request).toHaveBeenCalledOnce();

  const abort = new AbortController();
  const cancelled = client.query('identity.get', payload, 'refreshable-read', {
    signal: abort.signal,
  });
  abort.abort();
  await expect(cancelled).rejects.toMatchObject({ code: 'AGENT_SERVICE_WAIT_CANCELLED' });
  expect((client as any).queries.size).toBe(1);

  release();
  await expect(Promise.all([first, duplicate])).resolves.toEqual([identity, identity]);
  await Promise.resolve();
  expect((client as any).queries.size).toBe(0);
  expect((client as any).requests.size).toBe(0);
  const digest = (client as any).queryIdentities.get('refreshable-read') as string;
  expect(digest).toHaveLength(64);

  await expect(client.query('identity.get', payload, 'refreshable-read')).resolves.toEqual(
    identity,
  );
  expect(request).toHaveBeenCalledTimes(2);
  await expect(
    client.query('identity.get', { ...payload, agentId: 'other' }, 'refreshable-read'),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_REQUEST_ID_CONFLICT' });
  expect(request).toHaveBeenCalledTimes(2);
});

it('releases a failed read-only query so its exact request can be retried', async () => {
  let fail = true;
  const request = vi.fn(async (input: AgentServiceRequest) => {
    if (fail) throw new Error('private transport details');
    return reply(input, identity);
  });
  const client = new AgentServiceClient({ request }, { generation: 'generation-1' });
  const payload = { workspaceId: 'workspace', agentId: 'agent' };
  await expect(client.query('identity.get', payload, 'retryable-read')).rejects.toMatchObject({
    code: 'AGENT_SERVICE_TRANSPORT_FAILED',
  });
  expect((client as any).queries.size).toBe(0);
  fail = false;
  await expect(client.query('identity.get', payload, 'retryable-read')).resolves.toEqual(identity);
  expect(request).toHaveBeenCalledTimes(2);
});

it('keeps commands and read-only queries in one request-id namespace', async () => {
  const request = vi.fn(async (input: AgentServiceRequest) =>
    reply(
      input,
      input.kind === 'command'
        ? { requestId: input.requestId, generation: 'generation-1', durable: true, identity }
        : identity,
    ),
  );
  const client = new AgentServiceClient({ request }, { generation: 'generation-1' });
  await client.query('identity.get', { workspaceId: 'workspace', agentId: 'agent' }, 'shared-id');
  await expect(client.command('identity.create', create, 'shared-id')).rejects.toMatchObject({
    code: 'AGENT_SERVICE_REQUEST_ID_CONFLICT',
  });
  expect(request).toHaveBeenCalledOnce();
});
