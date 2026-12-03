import { expect, it, vi } from './vitest-compat';
import type { AgentMessage } from '../src/core';
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  Type,
  type Context,
} from '../src/model/native';
import { MiaoAgent } from '../src/agent/miao-agent';
import { MiaoAgentEventBus } from '../src/events/runtime-events';
import { StaticAuthProvider } from '../src/model/auth-provider';
import { emptySessionUsage } from '../src/foundation/contracts/agent/usage';
import {
  ContextManager,
  findCompactionCutPlan,
  type CompactionSummaryRequest,
  type Summarizer,
} from '../src/context/context-manager';
import { ContextService } from '../src/context/context-service';
import { estimateRequestTokens } from '../src/context/request-pressure';
import { createSummarizer } from '../src/context/summarizer';
import { MiaoModelCallJournal } from '../src/model/model-call-journal';
import type { CompactionRouteSnapshot } from '../src/context/settings';
import type { ModelUsage } from '../src/contracts';
import { SessionHarness } from '../src/runtime/session-harness';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';

const route: CompactionRouteSnapshot = {
  providerId: 'test-provider',
  modelId: 'test-model',
  api: 'test-api',
  contextWindow: 1_000,
  maxOutputTokens: 200,
  thinkingLevel: 'off',
};
const user = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 1 });
const toolCall = (id: string, name: string, path: string): AgentMessage =>
  fauxAssistantMessage(fauxToolCall(name, { path }, { id }), { stopReason: 'toolUse' });
const toolResult = (id: string, name: string): AgentMessage => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: name,
  content: [{ type: 'text', text: 'operation result' }],
  isError: false,
  timestamp: 2,
});
const providerUsage = (input: number): ModelUsage => ({
  tokens: { input, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: input + 5 },
  cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
});
const fixtureHistory = (): AgentMessage[] => [
  user('Original objective: inspect and update the framework.'),
  toolCall('read-a', 'file_read', '/src/a.ts'),
  toolResult('read-a', 'file_read'),
  toolCall('edit-a', 'file_edit', '/src/a.ts'),
  toolResult('edit-a', 'file_edit'),
  toolCall('read-spec', 'file_read', '/docs/spec.md'),
  toolResult('read-spec', 'file_read'),
  user(`Current request: ${'preserve the newest request and its progress '.repeat(16)}`),
  fauxAssistantMessage(`Current turn notes: ${'continue from this point '.repeat(60)}`),
  toolCall('tail-read', 'file_read', '/src/tail.ts'),
  toolResult('tail-read', 'file_read'),
  user('Recent tail that must remain visible.'),
];

it('does not recount an unchanged projection during a single preparation', async () => {
  const calls: AgentMessage[][] = [];
  const manager = new ContextManager({
    contextWindow: () => 1_000_000,
    requestPressureTokens: (messages) => {
      calls.push([...messages]);
      return 100;
    },
  });
  const history = [
    user('A stable message'),
    toolCall('read', 'file_read', '/a'),
    toolResult('read', 'file_read'),
  ];
  const projected = await manager.transform(history);
  expect(projected).toEqual(history);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
});

it('recounts a projection after pruning and retains the original transcript', async () => {
  const counts: string[] = [];
  const manager = new ContextManager({
    contextWindow: () => 1_000_000,
    compaction: { enabled: false },
    pruneAtTokens: 1,
    observationPrune: { toolName: 'file_read', keep: 0, notice: 'Observation retained elsewhere.' },
    requestPressureTokens: (messages) => {
      counts.push(JSON.stringify(messages));
      return 100;
    },
  });
  const history = [toolCall('read', 'file_read', '/a'), toolResult('read', 'file_read')];
  const before = structuredClone(history);
  const projected = await manager.transform(history);
  expect(JSON.stringify(projected)).toContain('Observation retained elsewhere.');
  expect(history).toEqual(before);
  expect(counts.some((entry) => entry.includes('operation result'))).toBe(true);
  expect(counts.some((entry) => entry.includes('Observation retained elsewhere.'))).toBe(true);
});

it('recounts with an asynchronous exact counter when the input changes between counts', async () => {
  const history = [user('before')];
  const observed: string[] = [];
  const manager = new ContextManager({ contextWindow: () => 1_000_000 });
  await manager.transform(history, undefined, undefined, async (messages) => {
    observed.push((messages[0] as { content: string }).content);
    if (observed.length === 1) (history[0] as { content: string }).content = 'after';
    return 100;
  });
  expect(observed).toEqual(['before', 'after', 'after']);
});

it('does not pass an unconfirmed owner answer to a host-supplied summarizer', async () => {
  const raw = fixtureHistory();
  raw.splice(
    1,
    0,
    Object.assign(user('unconfirmed private answer'), {
      miaoOwnerAnswer: { kind: 'owner-answer', requestId: 'question', toolCallId: 'call' },
      miaoOwnerAnswerCheckpoint: 'unconfirmed',
    }),
  );
  const summarize = vi.fn(async () => 'A compact checkpoint.');
  const manager = new ContextManager({
    contextWindow: () => route.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
    summarize,
  });
  manager.compactNow({ reason: 'manual' });
  await manager.transform(raw, undefined, route);
  expect(summarize).toHaveBeenCalled();
  for (const call of summarize.mock.calls)
    expect(JSON.stringify(call[0])).not.toContain('unconfirmed private answer');
});

it('summarizes the balanced span in one call and carries file details forward', async () => {
  const raw = fixtureHistory();
  const cut = findCompactionCutPlan(raw, 100);
  expect(cut.turnStartIndex).toBeDefined();
  expect(raw[cut.index]?.role).toBe('assistant');
  const calls: CompactionSummaryRequest[] = [];
  const starts: Array<{ operationId: number; reason: string }> = [];
  const endings: NonNullable<
    Parameters<NonNullable<ContextManager['onTransform']>>[0]['compaction']
  >[] = [];
  const manager = new ContextManager({
    contextWindow: () => route.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
    summarize: async (_messages, _previous, _signal, request) => {
      calls.push(request!);
      return {
        text: 'Earlier framework checkpoint.',
        usage: providerUsage(10),
      };
    },
  });
  manager.onCompactionStart = (event) =>
    starts.push({ operationId: event.operationId, reason: event.reason });
  manager.onTransform = (info) => {
    if (info.compaction) endings.push(info.compaction);
  };

  manager.compactNow({ reason: 'manual', instructions: 'Focus on the API contract.' });
  const firstProjection = await manager.transform(raw, undefined, route);
  expect(calls.map((call) => call.part)).toEqual(['combined']);
  expect(calls.every((call) => call.instructions === 'Focus on the API contract.')).toBe(true);
  expect(firstProjection[0]).toMatchObject({ role: 'compactionSummary' });
  const first = manager.snapshot(raw).summary!;
  expect(first.details).toEqual({
    readFiles: ['/docs/spec.md', '/src/tail.ts'],
    modifiedFiles: ['/src/a.ts'],
  });
  expect(first.usage?.tokens.input).toBe(10);
  expect(starts).toHaveLength(1);
  expect(endings[0]).toMatchObject({
    operationId: starts[0]!.operationId,
    reason: 'manual',
    outcome: 'compacted',
    selectedStartIndex: 0,
    selectedEndIndex: first.through,
    retainedStartIndex: first.through,
    summaryUsage: { tokens: { input: 10 } },
  });
  const restored = new ContextManager({
    contextWindow: () => route.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
  });
  expect(restored.restore(manager.snapshot(raw), raw)).toBe(true);
  expect(restored.snapshot(raw).summary?.details).toEqual(first.details);
  expect(restored.getState().lastCompaction?.operationId).toBe(starts[0]!.operationId);
  expect(
    restored.restore(manager.snapshot(raw), [user('edited covered prefix'), ...raw.slice(1)]),
  ).toBe(false);

  const extended = [
    ...raw,
    fauxAssistantMessage('Continue from the kept tail.'),
    toolCall('read-new', 'file_read', '/src/new.ts'),
    toolResult('read-new', 'file_read'),
    user(`A later request ${'new work '.repeat(20)}`),
    fauxAssistantMessage(`Latest notes: ${'keep the recent work '.repeat(30)}`),
  ];
  manager.compactNow({ reason: 'manual' });
  await manager.transform(extended, undefined, route);
  const second = manager.snapshot(extended).summary!;
  expect(second.text).toContain('Earlier framework checkpoint.');
  expect(second.details).toEqual({
    readFiles: ['/docs/spec.md', '/src/new.ts', '/src/tail.ts'],
    modifiedFiles: ['/src/a.ts'],
  });
  expect(endings.at(-1)?.outcome).toBe('compacted');
});

it('pairs manual no-op and summarization failure outcomes, and consumes a no-op instead of arming a later request', async () => {
  const summarize = vi.fn(async () => 'summary');
  const endings: string[] = [];
  const manager = new ContextManager({
    contextWindow: () => route.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
    summarize,
  });
  manager.onTransform = (info) => {
    if (info.compaction) endings.push(info.compaction.outcome);
  };
  manager.compactNow({ reason: 'manual', instructions: 'focus' });
  const short = [user('small conversation')];
  await manager.transform(short, undefined, route);
  expect(endings).toEqual(['no-op']);
  await manager.transform([user('moderate '.repeat(100))], undefined, route);
  expect(summarize).not.toHaveBeenCalled();

  const failing = new ContextManager({
    contextWindow: () => route.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
    summarize: async () => {
      throw new Error('provider detail');
    },
  });
  const failure: string[] = [];
  failing.onTransform = (info) => {
    if (info.compaction) failure.push(info.compaction.outcome);
  };
  const original = fixtureHistory();
  failing.compactNow();
  await expect(failing.transform(original, undefined, route)).resolves.toEqual(original);
  expect(failure).toEqual(['failed']);
});

it('settles a cancellation event and releases the ContextManager queue if a summarizer ignores abort', async () => {
  let started!: () => void;
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  const manager = new ContextManager({
    contextWindow: () => route.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
    summarize: async () => {
      started();
      return new Promise<string>(() => {});
    },
  });
  const endings: string[] = [];
  manager.onTransform = (info) => {
    if (info.compaction) endings.push(info.compaction.outcome);
  };
  manager.compactNow();
  const abort = new AbortController();
  const pending = manager.transform(fixtureHistory(), abort.signal, route);
  await begun;
  abort.abort(new Error('cancelled'));
  await expect(pending).rejects.toThrow('cancelled');
  expect(endings).toEqual(['cancelled']);
  await expect(manager.transform([user('next request')], undefined, route)).resolves.toEqual([
    user('next request'),
  ]);
});

it('keeps the route and resolved model policy fixed while one summary is underway', async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mutableRoute = { ...route };
  const mutablePolicy = {
    reserveTokens: 100,
    keepRecentTokens: 100,
    modelOverrides: { 'test-provider/test-model': { reserveTokens: 120 } },
  };
  let observed: CompactionSummaryRequest | undefined;
  const manager = new ContextManager({
    contextWindow: () => mutableRoute.contextWindow,
    compaction: mutablePolicy,
    summarize: async (_messages, _previous, _signal, request) => {
      observed = request;
      entered();
      await gate;
      return 'stable summary';
    },
  });
  manager.compactNow({ reason: 'manual' });
  const pending = manager.transform(fixtureHistory(), undefined, mutableRoute);
  await started;
  mutableRoute.providerId = 'changed-provider';
  mutableRoute.modelId = 'changed-model';
  mutableRoute.contextWindow = 400;
  mutablePolicy.modelOverrides['test-provider/test-model'].reserveTokens = 300;
  release();
  await pending;
  expect(observed?.route).toMatchObject({
    providerId: 'test-provider',
    modelId: 'test-model',
    contextWindow: 1_000,
  });
  expect(observed?.settings.reserveTokens).toBe(120);
});

it('does not let a failed assistant attempt with an undispatched call block later cuts', async () => {
  const abandoned = {
    ...toolCall('not-dispatched', 'file_edit', '/never-written'),
    stopReason: 'error' as const,
  } as AgentMessage;
  const raw = [
    user('Original task'),
    abandoned,
    user('New request'),
    fauxAssistantMessage('Completed separately.'),
    user('Continue without repeating the write.'),
  ];
  const summarize = vi.fn<Summarizer>(async () => 'Checkpoint.');
  const manager = new ContextManager({ contextWindow: () => 8192, summarize });
  manager.compactNow({ reason: 'overflow' });
  await manager.transform(raw);
  expect(manager.getState().lastCompaction).toMatchObject({
    outcome: 'compacted',
    selectedEndIndex: raw.length - 1,
  });
  expect(summarize.mock.calls[0]?.[0]).not.toContain(abandoned);
  expect(summarize.mock.calls[0]?.[3]).toMatchObject({
    details: { readFiles: [], modifiedFiles: [] },
  });
  expect(raw[1]).toBe(abandoned);
});

it('summarizes a fitting prefix in batches when the full span would overflow the summary model', async () => {
  const model = { ...fauxProvider().getModel(), contextWindow: 4096, maxTokens: 256 };
  const oldest = 'old fact '.repeat(780);
  const middle = 'middle fact '.repeat(780);
  const newest = 'latest fact '.repeat(780);
  const raw = [user(oldest), user(middle), user(newest), user('Continue.')];
  const original = structuredClone(raw);
  const calls: string[] = [];
  const summarize = createSummarizer(
    createModels(),
    model,
    512,
    async (_model, context, options) => {
      expect(estimateRequestTokens(context) + options.maxTokens!).toBeLessThanOrEqual(4096);
      calls.push(JSON.stringify(context.messages));
      return fauxAssistantMessage(`checkpoint ${calls.length}`);
    },
  );
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    maxOutputTokens: () => model.maxTokens,
    compaction: { triggerFraction: 0.85, reserveTokens: 512, keepRecentTokens: 100 },
    summarize,
  });
  const service = new ContextService({ manager });
  const prepared = await service.prepare({
    binding: { workspaceId: 'workspace', agentId: 'agent', sessionId: 'bounded-summary' },
    model,
    transcript: raw,
  });
  expect(calls.length).toBeGreaterThan(1);
  expect(calls[0]).toContain(oldest);
  expect(calls.at(-1)).toContain('checkpoint 1');
  expect(calls.join(' ')).toContain(middle);
  expect(prepared.budget.admitted).toBe(true);
  expect(prepared.context.messages).toEqual(
    expect.arrayContaining([user(newest), user('Continue.')]),
  );
  expect(raw).toEqual(original);
});

it.each(['chat', 'summary'] as const)(
  'runs %s for a long tool transcript below the token threshold',
  async (purpose) => {
    const faux = fauxProvider();
    const model = { ...faux.getModel(), contextWindow: 1_000_000, maxTokens: 128_000 };
    const models = createModels();
    models.setProvider(faux.provider);
    const history = [
      user('Inspect the source and keep the findings.'),
      ...Array.from({ length: 2_000 }, (_, index) => [
        toolCall(`read-${index}`, 'file_read', '/src/input.ts'),
        toolResult(`read-${index}`, 'file_read'),
      ]).flat(),
      user('Continue.'),
    ];
    const original = structuredClone(history);
    const observe = vi.fn();
    const journal = new MiaoModelCallJournal({ sink: { write: async () => {}, observe } });
    const select = {
      ...route,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxTokens,
    };
    const scope = { sessionId: 'long-history', workspaceId: 'workspace', purpose };
    const manager = new ContextManager({
      contextWindow: () => model.contextWindow,
      compaction: { triggerFraction: 0.85, reserveTokens: 512, keepRecentTokens: 1 },
      summarize: createSummarizer(models, model, 512, (route, context, options) =>
        journal.stream(models, route, context, options, scope).result(),
      ),
    });
    const received = vi.fn(({ messages }: Context) => {
      expect(messages).toHaveLength(4_002);
      expect(messages[2]).toMatchObject({ role: 'toolResult', toolCallId: 'read-0' });
      expect(messages[4_000]).toMatchObject({ role: 'toolResult', toolCallId: 'read-1999' });
      return fauxAssistantMessage('Verified checkpoint.');
    });
    faux.setResponses([received]);
    const service = new ContextService({ manager });
    const before = await service.prepare({
      binding: { ...scope, agentId: 'agent' },
      model,
      transcript: history,
    });
    expect(before.budget.admitted).toBe(true);
    expect(before.context.messages).toHaveLength(4_002);

    if (purpose === 'chat') {
      const result = await journal
        .stream(models, model, before.context, { maxTokens: model.maxTokens }, scope)
        .result();
      expect(result.content).toMatchObject([{ text: 'Verified checkpoint.' }]);
    } else {
      manager.compactNow({ reason: 'manual' });
      const projected = await manager.transform(history, undefined, select);
      expect(manager.getState().lastCompaction).toMatchObject({ outcome: 'compacted' });
      expect(projected).toMatchObject([{ role: 'compactionSummary' }, user('Continue.')]);
    }
    expect(history).toEqual(original);
    expect(received).toHaveBeenCalledTimes(1);
    expect(journal.list()).toMatchObject([{ purpose, status: 'succeeded' }]);
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({ purpose }),
      'model.request-evidence-unavailable',
      { messageCount: 4_002 },
    );
  },
);

it.each([false, true])(
  'commits no partial checkpoint if a later summary batch fails (cancelled: %s)',
  async (cancel) => {
    const model = { ...fauxProvider().getModel(), contextWindow: 4096, maxTokens: 256 };
    const raw = [
      user('old fact '.repeat(780)),
      user('middle fact '.repeat(780)),
      user('latest fact '.repeat(780)),
      user('Continue.'),
    ];
    const original = structuredClone(raw);
    const controller = new AbortController();
    let calls = 0;
    const summarize = createSummarizer(createModels(), model, 512, async () => {
      if (++calls === 1) return fauxAssistantMessage('Uncommitted checkpoint.');
      if (cancel) controller.abort();
      return fauxAssistantMessage('Incomplete checkpoint.', { stopReason: 'length' });
    });
    const manager = new ContextManager({
      contextWindow: () => model.contextWindow,
      compaction: { reserveTokens: 512, keepRecentTokens: 100 },
      summarize,
    });
    const transform = manager.transform(raw, controller.signal, {
      ...route,
      contextWindow: 4096,
      maxOutputTokens: 256,
    });
    if (cancel) await expect(transform).rejects.toThrow();
    else expect(await transform).toEqual(raw);
    expect(calls).toBe(2);
    expect(manager.getState().lastCompaction).toMatchObject({
      outcome: cancel ? 'cancelled' : 'failed',
      failureCode: cancel ? 'ABORTED' : 'SUMMARY_INCOMPLETE',
    });
    expect(manager.snapshot(raw).summary).toBeUndefined();
    expect(raw).toEqual(original);
  },
);

it('keeps a finished reply successful when preparing the next request cannot fit', async () => {
  const faux = fauxProvider();
  const model = { ...faux.getModel(), contextWindow: 8192, maxTokens: 512 };
  const events: string[] = [];
  const bus = new MiaoAgentEventBus();
  bus.subscribe((event) => events.push(event.type));
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    summarize: async () => undefined,
  });
  const answer = `Finished. ${'result '.repeat(6000)}`;
  const streamFn = vi.fn(() => {
    const message = fauxAssistantMessage(answer);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: 'stop', message });
    return stream;
  });
  const agent = new MiaoAgent({
    sessionId: 'finished-before-overflow',
    workspaceId: 'workspace',
    model: { providerId: model.provider, modelId: model.id },
    nativeModel: model,
    systemPrompt: 'Framework.',
    tools: [],
    authProvider: new StaticAuthProvider({ fixture: 'key' }),
    events: bus,
    contextManager: manager,
    streamFn,
  });
  try {
    await agent.prompt('Finish.');
    await agent.waitForIdle();
    expect(agent.getMessages().at(-1)).toMatchObject({ content: [{ text: answer }] });
    expect(agent.getState()).toMatchObject({ status: 'idle' });
    expect(events).not.toContain('agent-failed');
    await agent.prompt('Continue.');
    await agent.waitForIdle();
    expect(agent.getState().error?.code).toBe('CONTEXT_TOO_LARGE');
    expect(streamFn).toHaveBeenCalledTimes(1);
  } finally {
    agent.dispose();
  }
});

it.each(['overflow', 'length', 'opaque', 'coded'] as const)(
  'persists a %s attempt, compacts, and retries only after the request shrinks',
  async (recovery) => {
    const faux = fauxProvider();
    const model = { ...faux.getModel(), contextWindow: 32_768, maxTokens: 512 };
    const old = Array.from({ length: 20 }, (_, index) =>
      // The bare provider refusal is only treated as overflow when the request nearly fills the window.
      user(`Earlier turn ${index}: ${'history '.repeat(recovery === 'opaque' ? 640 : 200)}`),
    );
    let calls = 0,
      checkpointed = false;
    const events: any[] = [];
    const usage = providerUsage(12);
    const manager = new ContextManager({
      contextWindow: () => model.contextWindow,
      maxOutputTokens: () => model.maxTokens,
      compaction: { reserveTokens: 512, keepRecentTokens: 256 },
      summarize: async () => {
        expect(checkpointed).toBe(true);
        return { text: 'A compacted checkpoint.', usage };
      },
    });
    const eventBus = new MiaoAgentEventBus();
    const agent = new MiaoAgent({
      sessionId: 'compaction-session',
      workspaceId: 'workspace',
      model: { providerId: model.provider, modelId: model.id },
      nativeModel: model,
      systemPrompt: 'Continue safely.',
      tools: [],
      streamFn: () => {
        calls++;
        const message =
          recovery !== 'length' && calls === 1
            ? {
                ...fauxAssistantMessage(''),
                content: [],
                stopReason: 'error' as const,
                errorMessage:
                  recovery === 'opaque'
                    ? 'Provider HTTP 400: {"error":{"message":"The request was malformed or contained invalid parameters.","type":"invalid_request_error"}}'
                    : recovery === 'coded'
                      ? 'Provider HTTP 400: {"error":{"message":"Input has 403128 tokens.","code":"context_length_exceeded","type":"invalid_request_error"}}'
                      : 'context length exceeded',
              }
            : recovery === 'length' && calls === 1
              ? { ...fauxAssistantMessage('partial final'), stopReason: 'length' as const }
              : fauxAssistantMessage('Finished after compaction.');
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        if (message.stopReason === 'error' || message.stopReason === 'aborted')
          stream.push({ type: 'error', reason: message.stopReason, error: message });
        else stream.push({ type: 'done', reason: message.stopReason, message });
        return stream;
      },
      authProvider: new StaticAuthProvider({ fixture: 'key' }),
      events: eventBus,
      contextManager: manager,
      beforeContextRetry: async () => {
        checkpointed = true;
      },
    });
    agent.restore(old, emptySessionUsage());
    const remove = eventBus.subscribe((event) => events.push(event));
    try {
      await agent.prompt('Current objective');
      await agent.waitForIdle();
      expect(calls).toBe(2);
      const users = agent.getMessages().filter((message) => message.role === 'user');
      expect(users).toHaveLength(old.length + 1);
      expect(
        users.filter(
          (message) =>
            typeof message.content === 'string' && message.content === 'Current objective',
        ),
      ).toHaveLength(1);
      const reason = recovery === 'length' ? 'length' : 'overflow';
      expect(events.filter((event) => event.type === 'context-compacting')).toMatchObject([
        { reason },
      ]);
      expect(events.filter((event) => event.type === 'context-compacted')).toMatchObject([
        { outcome: 'compacted', reason },
      ]);
      expect(manager.getState().compactions).toBe(1);
      expect(events.filter((event) => event.type === 'agent-failed')).toEqual([]);
      expect(agent.getUsage().compactionOperations).toBe(1);
      expect(agent.getUsage().total.tokens.input).toBe(12);
    } finally {
      remove();
      agent.dispose();
    }
  },
);

it('does not compact for a bare provider refusal when the context is far from the window', async () => {
  const faux = fauxProvider();
  const model = { ...faux.getModel(), contextWindow: 32_768, maxTokens: 512 };
  const old = Array.from({ length: 5 }, (_, index) => user(`Earlier turn ${index}: short`));
  let calls = 0;
  const events: any[] = [];
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    maxOutputTokens: () => model.maxTokens,
    compaction: { reserveTokens: 512, keepRecentTokens: 256 },
    summarize: async () => ({ text: 'unused', usage: providerUsage(1) }),
  });
  const eventBus = new MiaoAgentEventBus();
  const agent = new MiaoAgent({
    sessionId: 'opaque-low',
    workspaceId: 'workspace',
    model: { providerId: model.provider, modelId: model.id },
    nativeModel: model,
    systemPrompt: 'Continue safely.',
    tools: [],
    streamFn: () => {
      calls++;
      const message = {
        ...fauxAssistantMessage(''),
        content: [],
        stopReason: 'error' as const,
        errorMessage:
          'Provider HTTP 400: {"error":{"message":"The request was malformed or contained invalid parameters.","type":"invalid_request_error"}}',
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'error', reason: 'error', error: message });
      return stream;
    },
    authProvider: new StaticAuthProvider({ fixture: 'key' }),
    events: eventBus,
    contextManager: manager,
  });
  agent.restore(old, emptySessionUsage());
  const remove = eventBus.subscribe((event) => events.push(event));
  try {
    await agent.prompt('Current objective');
    await agent.waitForIdle();
    expect(calls).toBe(1);
    expect(events.filter((event) => event.type === 'context-compacting')).toEqual([]);
  } finally {
    remove();
    agent.dispose();
  }
});

it('does not retry a visible overflow response or a run with unresolved Host effects', async () => {
  const faux = fauxProvider(),
    model = { ...faux.getModel(), contextWindow: 32_768, maxTokens: 512 };
  const raw = Array.from({ length: 10 }, (_, index) =>
    user(`Earlier work ${index}: ${'retain this evidence '.repeat(20)}`),
  );
  for (const mode of ['visible', 'unresolved'] as const) {
    let calls = 0;
    const summarize = vi.fn(async () => 'must not be used');
    const manager = new ContextManager({
      contextWindow: () => model.contextWindow,
      compaction: { reserveTokens: 512, keepRecentTokens: 128 },
      summarize,
    });
    const agent = new MiaoAgent({
      sessionId: `blocked-${mode}`,
      workspaceId: 'workspace',
      model: { providerId: model.provider, modelId: model.id },
      nativeModel: model,
      systemPrompt: 'Framework.',
      tools: [],
      authProvider: new StaticAuthProvider({ fixture: 'key' }),
      events: new MiaoAgentEventBus(),
      contextManager: manager,
      canRetryContextRecovery: () => mode !== 'unresolved',
      streamFn: () => {
        calls++;
        const message = {
          ...fauxAssistantMessage(mode === 'visible' ? 'partial provider output' : ''),
          ...(mode === 'visible' ? {} : { content: [] }),
          stopReason: 'error' as const,
          errorMessage: 'context length exceeded',
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'error', reason: 'error', error: message });
        return stream;
      },
    });
    agent.restore(raw, emptySessionUsage());
    try {
      await agent.prompt('Current objective');
      await agent.waitForIdle();
      expect(calls).toBe(1);
      expect(summarize).not.toHaveBeenCalled();
    } finally {
      agent.dispose();
    }
  }
});

it('checks the automatic threshold after tool results', async () => {
  const faux = fauxProvider(),
    model = { ...faux.getModel(), contextWindow: 8_192, maxTokens: 512 };
  let calls = 0;
  const events: string[] = [];
  const bus = new MiaoAgentEventBus();
  bus.subscribe((event) => {
    events.push(event.type);
  });
  const tool = {
    name: 'read',
    label: 'Read',
    description: 'Read a fixture.',
    parameters: Type.Object({ id: Type.String() }),
    execute: async () => ({
      content: [{ type: 'text' as const, text: 'read complete' }],
      details: { read: true },
    }),
  };
  const summarize = vi.fn(async () => 'A compact checkpoint.');
  const pressureCalls: number[] = [];
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
    requestPressureTokens: (messages) => {
      if (messages.some((message) => message.role === 'compactionSummary')) return undefined;
      const pressure = messages.some((message) => message.role === 'toolResult')
        ? 8_093
        : undefined;
      if (pressure) pressureCalls.push(pressure);
      return pressure;
    },
    summarize,
  });
  const agent = new MiaoAgent({
    sessionId: 'after-tool',
    workspaceId: 'workspace',
    model: { providerId: model.provider, modelId: model.id },
    nativeModel: model,
    systemPrompt: 'Framework.',
    tools: [tool],
    authProvider: new StaticAuthProvider({ fixture: 'key' }),
    events: bus,
    contextManager: manager,
    streamFn: () => {
      const message =
        calls++ === 0
          ? fauxAssistantMessage(fauxToolCall('read', { id: 'one' }, { id: 'read-one' }), {
              stopReason: 'toolUse',
            })
          : fauxAssistantMessage('done');
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: message.stopReason, message });
      return stream;
    },
  });
  agent.restore(
    Array.from({ length: 10 }, (_, index) =>
      user(`Prior request ${index}: ${'retain useful context '.repeat(25)}`),
    ),
  );
  try {
    await agent.prompt('Read and finish.');
    await agent.waitForIdle();
    expect(calls).toBe(2);
    expect(pressureCalls).toContain(8_093);
    expect(summarize).toHaveBeenCalledOnce();
    expect(manager.getState().compactions).toBe(1);
    expect(events.indexOf('tool-completed')).toBeLessThan(events.indexOf('context-compacting'));
    expect(events.filter((type) => type === 'context-compacting')).toHaveLength(1);
  } finally {
    agent.dispose();
  }
});

it('automatically compacts at the threshold after a terminal reply without waiting for another input', async () => {
  const faux = fauxProvider();
  const model = { ...faux.getModel(), contextWindow: 8_192, maxTokens: 512 };
  const summarize = vi.fn(async () => 'A compact checkpoint.');
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
    requestPressureTokens: (messages) =>
      messages.some((message) => message.role === 'compactionSummary')
        ? undefined
        : messages.some((message) => message.role === 'assistant')
          ? 8_092
          : undefined,
    summarize,
  });
  const bus = new MiaoAgentEventBus();
  const events: string[] = [];
  bus.subscribe((event) => events.push(event.type));
  let modelCalls = 0;
  const agent = new MiaoAgent({
    sessionId: 'terminal-threshold',
    workspaceId: 'workspace',
    model: { providerId: model.provider, modelId: model.id },
    nativeModel: model,
    systemPrompt: 'Framework.',
    tools: [],
    authProvider: new StaticAuthProvider({ fixture: 'key' }),
    events: bus,
    contextManager: manager,
    streamFn: () => {
      modelCalls++;
      const message = fauxAssistantMessage('Done.');
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: 'stop', message });
      return stream;
    },
  });
  agent.restore(
    Array.from({ length: 10 }, (_, index) => user(`Earlier ${index}: ${'context '.repeat(50)}`)),
  );
  try {
    await agent.prompt('Finish.');
    await agent.waitForIdle();
    expect(modelCalls).toBe(1);
    expect(summarize).toHaveBeenCalledOnce();
    expect(events.indexOf('message-completed')).toBeLessThan(events.indexOf('context-compacting'));
    expect(events.indexOf('context-compacted')).toBeLessThan(events.indexOf('agent-idle'));
  } finally {
    agent.dispose();
  }
});

it('compacts before taking a steer that arrived while the threshold-crossing reply was running', async () => {
  const faux = fauxProvider();
  const model = { ...faux.getModel(), contextWindow: 8_192, maxTokens: 512 };
  let started!: () => void, compactStarted!: () => void, releaseSummary!: () => void;
  const modelStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const summarizing = new Promise<void>((resolve) => {
    compactStarted = resolve;
  });
  const summaryGate = new Promise<void>((resolve) => {
    releaseSummary = resolve;
  });
  let finishFirst!: () => void;
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    compaction: { reserveTokens: 100, keepRecentTokens: 100 },
    requestPressureTokens: (messages) =>
      messages.some((message) => message.role === 'compactionSummary')
        ? undefined
        : messages.some((message) => message.role === 'assistant')
          ? 8_092
          : undefined,
    summarize: async () => {
      compactStarted();
      await summaryGate;
      return 'A compact checkpoint.';
    },
  });
  let modelCalls = 0;
  const agent = new MiaoAgent({
    sessionId: 'threshold-before-steer',
    workspaceId: 'workspace',
    model: { providerId: model.provider, modelId: model.id },
    nativeModel: model,
    systemPrompt: 'Framework.',
    tools: [],
    authProvider: new StaticAuthProvider({ fixture: 'key' }),
    events: new MiaoAgentEventBus(),
    contextManager: manager,
    streamFn: () => {
      const call = modelCalls++;
      const message = fauxAssistantMessage(call === 0 ? 'First reply.' : 'Second reply.');
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message });
      if (call === 0) {
        finishFirst = () => stream.push({ type: 'done', reason: 'stop', message });
        started();
      } else stream.push({ type: 'done', reason: 'stop', message });
      return stream;
    },
  });
  agent.restore(
    Array.from({ length: 10 }, (_, index) => user(`Earlier ${index}: ${'context '.repeat(50)}`)),
  );
  try {
    await agent.prompt('First request.');
    await modelStarted;
    agent.steer('Waiting steer.');
    finishFirst();
    await summarizing;
    expect(modelCalls).toBe(1);
    expect(JSON.stringify(agent.getMessages())).not.toContain('Waiting steer.');
    releaseSummary();
    await agent.waitForIdle();
    expect(modelCalls).toBe(2);
    expect(JSON.stringify(agent.getMessages())).toContain('Waiting steer.');
  } finally {
    releaseSummary();
    agent.dispose();
  }
});

it('runs manual compact immediately with focus instructions and returns an explicit result', async () => {
  const faux = fauxProvider(),
    model = { ...faux.getModel(), contextWindow: 8_192, maxTokens: 512 };
  const messages = Array.from({ length: 8 }, (_, index) =>
    user(`Earlier assignment ${index}: ${'important detail '.repeat(30)}`),
  );
  let request: CompactionSummaryRequest | undefined;
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    compaction: { reserveTokens: 512, keepRecentTokens: 100 },
    summarize: async (_messages, _previous, _signal, value) => {
      request = value;
      return 'Manual checkpoint.';
    },
  });
  const agent = new MiaoAgent({
    sessionId: 'manual-compact',
    workspaceId: 'workspace',
    model: { providerId: model.provider, modelId: model.id },
    nativeModel: model,
    systemPrompt: 'Framework.',
    tools: [],
    authProvider: new StaticAuthProvider({ fixture: 'key' }),
    events: new MiaoAgentEventBus(),
    contextManager: manager,
    streamFn: faux.provider.streamSimple,
  });
  agent.restore(messages, emptySessionUsage());
  try {
    const result = await agent.compactNow('Preserve the exact interface names.');
    expect(result).toMatchObject({ reason: 'manual', outcome: 'compacted' });
    expect(request?.instructions).toBe('Preserve the exact interface names.');
    expect(agent.getMessages()).toEqual(messages);
    await expect(agent.compactNow()).resolves.toMatchObject({ reason: 'manual', outcome: 'no-op' });
  } finally {
    agent.dispose();
  }
});

it('uses the host-selected window fraction and the current route output allowance', async () => {
  const make = (pressure: number) => {
    const summarize = vi.fn(async () => 'Checkpoint.');
    const manager = new ContextManager({
      contextWindow: () => 100_000,
      compaction: { triggerFraction: 0.85, reserveOutputTokens: true, keepRecentTokens: 100 },
      requestPressureTokens: (messages) =>
        messages.some((message) => message.role === 'compactionSummary') ? 100 : pressure,
      summarize,
    });
    return { manager, summarize };
  };
  const selected = { ...route, contextWindow: 100_000, maxOutputTokens: 2_000 };
  const before = make(84_999);
  await before.manager.transform(fixtureHistory(), undefined, selected);
  expect(before.summarize).not.toHaveBeenCalled();
  const at = make(85_000);
  await at.manager.transform(fixtureHistory(), undefined, selected);
  expect(at.summarize).toHaveBeenCalled();
  const output = make(80_001);
  await output.manager.transform(fixtureHistory(), undefined, {
    ...selected,
    maxOutputTokens: 20_000,
  });
  expect(output.summarize).toHaveBeenCalled();
});

it('scales the default retained tail when a user selects a low threshold', async () => {
  const summarize = vi.fn(async () => 'Checkpoint.');
  const manager = new ContextManager({
    contextWindow: () => 100_000,
    compaction: { triggerFraction: 0.01 },
    requestPressureTokens: (messages) =>
      messages.some((message) => message.role === 'compactionSummary') ? 100 : 1000,
    summarize,
  });
  let keep: number | undefined;
  manager.onCompactionStart = (event) => {
    keep = event.pressure.keepRecentTokens;
  };
  await manager.transform([...fixtureHistory(), user('Latest task '.repeat(400))], undefined, {
    ...route,
    contextWindow: 100_000,
    maxOutputTokens: 2000,
  });
  expect(keep).toBe(500);
  expect(summarize).toHaveBeenCalledTimes(1);
});

it('still compacts a balanced span on overflow when the retained tail exceeds the trigger', async () => {
  const raw = fixtureHistory();
  const original = structuredClone(raw);
  const summarize = vi.fn(async () => 'Checkpoint.');
  const manager = new ContextManager({
    contextWindow: () => 16_384,
    compaction: { keepRecentTokens: 20_000 },
    summarize,
  });
  const selected = { ...route, contextWindow: 16_384, maxOutputTokens: 2_000 };
  await manager.transform(raw, undefined, selected);
  expect(summarize).not.toHaveBeenCalled();
  manager.compactNow({ reason: 'overflow' });
  const projected = await manager.transform(raw, undefined, selected);
  expect(summarize).toHaveBeenCalledTimes(1);
  expect(manager.getState().lastCompaction).toMatchObject({
    reason: 'overflow',
    outcome: 'compacted',
  });
  expect(projected[0]).toMatchObject({ role: 'compactionSummary' });
  expect(raw).toEqual(original);
});

it('preserves standing compaction when host:dynamic-context transitions between empty and non-empty', async () => {
  const faux = fauxProvider(),
    model = { ...faux.getModel(), contextWindow: 8_192, maxTokens: 512 };
  const seen: string[] = [];
  faux.setResponses([
    (context) => {
      seen.push(JSON.stringify(context.messages));
      return fauxAssistantMessage('Ack 1.');
    },
    (context) => {
      seen.push(JSON.stringify(context.messages));
      return fauxAssistantMessage('Ack 2.');
    },
  ]);
  const messages = Array.from({ length: 8 }, (_, index) =>
    user(`Earlier assignment ${index}: ${'important detail '.repeat(30)}`),
  );
  let dynamic: string | undefined;
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    compaction: { reserveTokens: 512, keepRecentTokens: 100 },
    summarize: async () => 'Manual checkpoint.',
  });
  const agent = new MiaoAgent({
    sessionId: 'dynamic-context-compact',
    workspaceId: 'workspace',
    model: { providerId: model.provider, modelId: model.id },
    nativeModel: model,
    systemPrompt: 'Framework.',
    tools: [],
    authProvider: new StaticAuthProvider({ faux: 'local' }),
    events: new MiaoAgentEventBus(),
    contextManager: manager,
    getDynamicContext: () => dynamic,
    streamFn: faux.provider.streamSimple,
  });
  agent.restore(messages, emptySessionUsage());
  try {
    await expect(agent.compactNow()).resolves.toMatchObject({
      reason: 'manual',
      outcome: 'compacted',
    });

    dynamic = 'Response language: Simplified Chinese.';
    await agent.prompt('Follow-up 1');
    await agent.waitForIdle();
    expect(seen[0]).toContain('Manual checkpoint.');
    expect(seen[0]).not.toContain('Earlier assignment 0');
    expect(seen[0]).toContain('Response language: Simplified Chinese.');

    dynamic = undefined;
    await agent.prompt('Follow-up 2');
    await agent.waitForIdle();
    expect(seen[1]).toContain('Manual checkpoint.');
    expect(seen[1]).not.toContain('Earlier assignment 0');
    expect(seen[1]).not.toContain('host:dynamic-context');
  } finally {
    agent.dispose();
  }
});

it('preserves standing compaction when framework:children transitions between empty and non-empty', async () => {
  const faux = fauxProvider(),
    model = { ...faux.getModel(), contextWindow: 8_192, maxTokens: 512 };
  const seen: string[] = [];
  faux.setResponses([
    (context) => {
      seen.push(JSON.stringify(context.messages));
      return fauxAssistantMessage('Child ack 1.');
    },
    (context) => {
      seen.push(JSON.stringify(context.messages));
      return fauxAssistantMessage('Child ack 2.');
    },
  ]);
  const messages = Array.from({ length: 8 }, (_, index) =>
    user(`Earlier assignment ${index}: ${'important detail '.repeat(30)}`),
  );
  let children = '';
  const store = new InMemoryHarnessStore();
  const harness = new SessionHarness({
    harness: {
      store,
      currentTask: () => null,
      checkpoint: () => undefined,
      journal: () => {},
      context: () => null,
    },
    skills: { list: () => [] },
    hasSkillSources: () => false,
    scopeRoot: () => undefined,
    identity: () => ({ workspaceId: 'workspace', agentId: null, sessionId: 'children-compact' }),
    canSeeImages: () => false,
    limitations: () => [],
    isResearch: () => false,
    researchToolAllowed: () => true,
    childSummary: () => children,
    childRelation: () => null,
    discoverSkills: () => [],
    adoptSkill: () => undefined,
    preparationFailed: () => {},
    allowUnofficialTools: true,
    disposed: () => false,
    now: () => 100,
  } as never);
  const sessionRecord = {
    id: 'children-compact',
    workspaceId: 'workspace',
    agentId: null,
    model: { providerId: model.provider, modelId: model.id },
    createdAt: 1,
    updatedAt: 1,
  } as never;
  const manager = new ContextManager({
    contextWindow: () => model.contextWindow,
    compaction: { reserveTokens: 512, keepRecentTokens: 100 },
    summarize: async () => 'Manual checkpoint.',
  });
  const agent = new MiaoAgent({
    sessionId: 'children-compact',
    workspaceId: 'workspace',
    model: { providerId: model.provider, modelId: model.id },
    nativeModel: model,
    systemPrompt: 'Framework.',
    tools: [],
    authProvider: new StaticAuthProvider({ faux: 'local' }),
    events: new MiaoAgentEventBus(),
    contextManager: manager,
    getContextContributions: () => harness.getContextContributions(sessionRecord),
    streamFn: faux.provider.streamSimple,
  });
  agent.restore(messages, emptySessionUsage());
  try {
    await expect(agent.compactNow()).resolves.toMatchObject({
      reason: 'manual',
      outcome: 'compacted',
    });

    children = 'Active child: worker-1 (running).';
    await agent.prompt('Check child');
    await agent.waitForIdle();
    expect(seen[0]).toContain('Manual checkpoint.');
    expect(seen[0]).not.toContain('Earlier assignment 0');
    expect(seen[0]).toContain('Active child: worker-1 (running).');

    children = '';
    await agent.prompt('After child unloaded');
    await agent.waitForIdle();
    expect(seen[1]).toContain('Manual checkpoint.');
    expect(seen[1]).not.toContain('Earlier assignment 0');
    expect(seen[1]).not.toContain('framework:children');
  } finally {
    agent.dispose();
  }
});
