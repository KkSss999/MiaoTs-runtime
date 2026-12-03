import { describe, expect, it, vi } from './vitest-compat';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  createModels,
  createAssistantMessageEventStream,
  Type,
  type AssistantMessage,
} from '../src/model/native/index';
import {
  MiaoModelCallJournal,
  receiptFetch,
  observeModelFetch,
  type ModelCallEntry,
} from '../src/model/model-call-journal';
import { ModelCallJournal } from '../src/foundation/model/journal';
import { encodeCanonicalRequestBody } from '../src/foundation/model/canonical';
import { createHash } from 'node:crypto';
import { hashOf, stableStringify } from '../src/foundation/model/hash';
import { ModelSystem } from '../src/foundation/model/model-system';
import { createStaticConfigurationSource } from '../src/foundation/model/configuration';
const session = { id: 'session', workspaceId: 'workspace' };
const fixtureModel = () => fauxProvider().getModel();

it('encodes and hashes image context without a second whole-request JSON string', () => {
  const image = 'x'.repeat(256 * 1024);
  const request = {
    schemaVersion: 1 as const,
    messages: [
      {
        role: 'user' as const,
        parts: [{ type: 'image' as const, mimeType: 'image/png', data: image }],
      },
    ],
  };
  const expected = createHash('sha256').update(stableStringify(request)).digest('hex');
  const original = JSON.stringify;
  const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown) => {
    if (value === image || (value && typeof value === 'object' && 'messages' in value))
      throw new Error('bulk request serialization');
    return original(value);
  }) as typeof JSON.stringify);
  try {
    expect(hashOf(encodeCanonicalRequestBody(request))).toBe(expected);
  } finally {
    spy.mockRestore();
  }
});

it('does not retain observed HTTP payloads for a metadata-only sink or grow its recent records past the sink budget', async () => {
  const ended: ModelCallEntry[] = [];
  const store = {
    observe: vi.fn(),
    observeWireBodyOnly: true,
    recentRecordLimit: 2,
    write: async (entry: ModelCallEntry) => {
      if (entry.record.status !== 'started') ended.push(entry);
    },
  };
  const journal = new MiaoModelCallJournal({ sink: store });
  for (let i = 0; i < 3; i++) {
    const stream = journal.wrap(
      fixtureModel(),
      { messages: [] },
      { fetch: async () => new Response('') },
      { sessionId: 's', workspaceId: 'w', purpose: 'chat' },
      (options) => {
        const out = createAssistantMessageEventStream();
        void options.fetch!('https://example.test', {
          method: 'POST',
          body: '{"toolHistory":"test"}',
        }).then(() =>
          out.push({ type: 'done', reason: 'stop', message: fauxAssistantMessage('done') }),
        );
        return out;
      },
    );
    await stream.result();
  }
  expect(ended.at(-1)?.wirePayloads).toEqual([]);
  expect(ended.at(-1)?.record.attempts).toBe(1);
  expect(
    store.observe.mock.calls.some(
      ([, event, data]) => event === 'http.request' && data.body === '{"toolHistory":"test"}',
    ),
  ).toBe(true);
  expect(journal.list().map((record) => record.requestId)).toEqual(
    ended.slice(-2).map((entry) => entry.record.requestId),
  );
});

it('keeps distinct HTTP attempt identities on the canonical model path', async () => {
  const model = fixtureModel();
  const observe = vi.fn();
  const journal = new ModelCallJournal({ store: { write: async () => {}, observe } });
  const system = new ModelSystem({
    journal,
    config: createStaticConfigurationSource([
      { providerId: model.provider, modelId: model.id, protocol: model.api },
    ]),
    native: {
      resolve: () => model,
      fetch: async () => new Response('ok'),
      stream: (_model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          for (let attempt = 1; attempt <= 2; attempt++)
            await (
              await options.fetch!('https://example.test', {
                method: 'POST',
                body: JSON.stringify({ attempt }),
              })
            ).text();
          stream.push({ type: 'done', reason: 'stop', message: fauxAssistantMessage('done') });
        })();
        return stream;
      },
    },
  });
  const result = await system.stream({
    providerId: model.provider,
    modelId: model.id,
    body: { schemaVersion: 1, messages: [] },
    scope: { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'chat' },
  });
  expect(result.attempts).toBe(2);
  expect(
    observe.mock.calls
      .filter(([, event]) => event === 'http.request')
      .map(([, , data]) => data.attemptId),
  ).toEqual([1, 2]);
});

it('observes provider billing receipts while preserving the complete SSE bytes', async () => {
  const body = 'data: {"id":"gen_1","usage":{"cost":0.0123}}\n\ndata: [DONE]\n\n';
  const receipt = vi.fn();
  const transport = receiptFetch(async () => new Response(body), receipt);
  expect(await (await transport('https://example.test')).text()).toBe(body);
  expect(receipt).toHaveBeenCalledWith('gen_1', 0.0123);
});

describe('request evidence and cost accounting', () => {
  it('records an already serialized wire body without serializing its image data again', async () => {
    const model = fixtureModel();
    const saved: ModelCallEntry[] = [];
    const journal = new MiaoModelCallJournal({
      sink: {
        write: async (entry) => {
          saved.push(entry);
        },
      },
    });
    const body = JSON.stringify({ wireOnly: 'x'.repeat(256 * 1024) });
    const stringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: any, ...args: any[]) => {
      if (value?.wireOnly) throw new Error('wire body serialized twice');
      return (stringify as any)(value, ...args);
    }) as typeof JSON.stringify);
    try {
      const result = await journal
        .wrap(
          model,
          { messages: [] },
          { fetch: async () => new Response('') },
          { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'chat' },
          (options) => {
            const stream = createAssistantMessageEventStream();
            void options.fetch!('https://example.test', { method: 'POST', body }).then(() => {
              stream.push({ type: 'done', reason: 'stop', message: fauxAssistantMessage('done') });
            });
            return stream;
          },
        )
        .result();
      expect(result.stopReason).toBe('stop');
      expect(saved.at(-1)?.wirePayloads).toEqual([{ wireOnly: 'x'.repeat(256 * 1024) }]);
      expect(saved.at(-1)?.record.attempts).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
  it('routes Responses through the registered native provider and retains canonical request evidence', async () => {
    const native = fauxProvider({
      api: 'openai-responses',
      provider: 'openai',
      models: [{ id: 'gpt-5' }],
    });
    const models = createModels();
    models.setProvider(native.provider);
    const model = native.getModel();
    const received = vi.fn((context) => {
      expect(context).toMatchObject({
        systemPrompt: 'system',
        messages: [{ role: 'user', content: 'hello' }],
      });
      return fauxAssistantMessage('managed', { responseId: 'resp-test' });
    });
    native.setResponses([received]);
    const saved: ModelCallEntry[] = [];
    const journal = new MiaoModelCallJournal({
      sink: {
        write: async (entry) => {
          saved.push(structuredClone(entry));
        },
      },
    });
    const output = journal.stream(
      models,
      model,
      {
        systemPrompt: 'system',
        messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
        tools: [],
      },
      {},
      { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'chat' },
    );
    const result = await output.result();
    expect(result.content).toEqual([{ type: 'text', text: 'managed' }]);
    expect(result.responseId).toBe('resp-test');
    expect(received).toHaveBeenCalledOnce();
    expect(journal.list()[0]).toMatchObject({
      protocol: 'openai-responses',
      providerId: 'openai',
      modelId: 'gpt-5',
      status: 'succeeded',
    });
    expect(saved.at(-1)?.request).toMatchObject({ messages: expect.any(Array) });
    expect(JSON.stringify(saved.at(-1)?.request)).toContain('hello');
  });

  it('stores reconstructable model inputs without tool implementations or credential options', async () => {
    const model = fixtureModel();
    const saved: ModelCallEntry[] = [];
    const journal = new MiaoModelCallJournal({
      enrich: () => ({ taskId: 'task', executionId: 'execution' }),
      sink: {
        write: async (entry) => {
          saved.push(structuredClone(entry));
        },
      },
    });
    const context = {
      systemPrompt: 'stable system',
      messages: [{ role: 'user' as const, content: 'read inventory', timestamp: 1 }],
      tools: [
        {
          name: 'read',
          description: 'read',
          parameters: Type.Object({}),
          execute: () => undefined,
        },
      ],
    };
    const output = journal.wrap(
      model,
      context,
      { apiKey: 'never-log-this', maxTokens: 128 },
      { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'chat' },
      () => {
        const result = fauxAssistantMessage('done');
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: result });
        stream.push({ type: 'done', reason: 'stop', message: result });
        return stream;
      },
    );
    expect((await output.result()).stopReason).toBe('stop');
    expect(saved.at(-1)?.record.status).toBe('succeeded');
    expect(JSON.stringify(saved)).not.toContain('never-log-this');
    expect(saved.at(-1)?.record).toMatchObject({
      taskId: 'task',
      executionId: 'execution',
      requestFormatVersion: 1,
      configurationHash: expect.any(String),
      toolSchemaHash: expect.any(String),
      projectionHash: expect.any(String),
    });
    expect(JSON.stringify(saved)).toContain('stable system');
    expect(journal.list()[0]?.billedCostUsd).toBeNull();
    expect(journal.list()[0]?.estimatedCostUsd).toBeNull();
  });
  it('records an already cancelled call without starting the provider', async () => {
    const model = fixtureModel();
    const controller = new AbortController();
    controller.abort();
    const start = vi.fn();
    const journal = new MiaoModelCallJournal();
    const output = journal.wrap(
      model,
      { messages: [] },
      { signal: controller.signal },
      { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'summary' },
      start,
    );
    expect((await output.result()).stopReason).toBe('aborted');
    expect(start).not.toHaveBeenCalled();
    expect(journal.list()[0]?.status).toBe('cancelled');
  });
  it('records an empty or truncated turn as a failure while keeping its usage and tool-only turns as success', async () => {
    const journal = new MiaoModelCallJournal();
    const scope = {
      sessionId: session.id,
      workspaceId: session.workspaceId,
      purpose: 'chat' as const,
    };
    const run = (model: AssistantMessage) =>
      journal
        .wrap(fixtureModel(), { messages: [] }, {}, scope, () => {
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'done', reason: model.stopReason, message: model });
          return stream;
        })
        .result();
    await run({
      ...fauxAssistantMessage([]),
      usage: {
        input: 11117,
        output: 15,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 11132,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    await run(
      fauxAssistantMessage([fauxToolCall('weather', { city: '上海' }, { id: 'call_1' })], {
        stopReason: 'toolUse',
      }),
    );
    expect(journal.list()[0]).toMatchObject({
      status: 'failed',
      errorCode: 'EMPTY_RESPONSE',
      usage: { tokens: { input: 11117, output: 15 } },
    });
    // A tool-only turn has no prose and is still a delivered response.
    expect(journal.list()[1]).toMatchObject({ status: 'succeeded' });
  });
  it('records native decision costs and failures as separate actual outcomes', async () => {
    const journal = new MiaoModelCallJournal();
    const scope = { sessionId: 'one', workspaceId: 'workspace', purpose: 'collect-field' as const };
    const route = { providerId: 'provider', modelId: 'jev', protocol: 'decisions' };
    await journal.decision({ questions: {} }, scope, route, async () => ({
      model: 'jev',
      usage: { inputTokens: 10, outputTokens: 2, cost: 0.01 },
    }));
    await expect(
      journal.decision({}, scope, route, async () => {
        throw new Error('provider failure');
      }),
    ).rejects.toThrow('provider failure');
    expect(journal.list().map((record) => record.status)).toEqual(['succeeded', 'failed']);
    expect(journal.list()[0]?.billedCostUsd).toBe(0.01);
    expect(journal.list()[1]?.billedCostUsd).toBeNull();
  });
  it('keeps wire payloads and dispatches successfully when persistence fails', async () => {
    const model = fixtureModel();
    const saved: ModelCallEntry[] = [];
    const journal = new MiaoModelCallJournal({
      sink: {
        write: async (entry) => {
          saved.push(structuredClone(entry));
        },
      },
    });
    const output = journal.wrap(
      model,
      { messages: [] },
      {
        maxTokens: 321,
        fetch: async () => new Response('{}'),
        onPayload: (payload) => ({ ...(payload as object), effective: true }),
      },
      { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'chat' },
      (options) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          for (const attempt of [1, 2]) {
            const raw = { attempt };
            const effective = (await options.onPayload?.(raw, model)) ?? raw;
            await options.fetch!('https://example.test/model', {
              method: 'POST',
              body: JSON.stringify(effective),
            });
          }
          const message = fauxAssistantMessage('done');
          stream.push({ type: 'done', reason: 'stop', message });
        })();
        return stream;
      },
    );
    expect((await output.result()).stopReason).toBe('stop');
    expect(saved.at(-1)?.wirePayloads).toEqual([
      { attempt: 1, effective: true },
      { attempt: 2, effective: true },
    ]);
    expect(journal.list()[0]?.attempts).toBe(2);
    const unavailable = new MiaoModelCallJournal({
      sink: {
        write: async () => {
          throw new Error('disk full');
        },
      },
    });
    const start = vi.fn(() => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message: fauxAssistantMessage('still works') });
      return stream;
    });
    const failed = unavailable.wrap(
      model,
      { messages: [] },
      {},
      { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'chat' },
      start,
    );
    expect((await failed.result()).stopReason).toBe('stop');
    expect(start).toHaveBeenCalledOnce();
  });
});

it('captures raw response bytes and HTTP errors without consuming the provider body', async () => {
  const model = fixtureModel();
  const observed: Array<{ event: string; data: unknown }> = [];
  const journal = new MiaoModelCallJournal({
    sink: {
      write: async () => {},
      observe: (_record, event, data) => observed.push({ event, data }),
    },
  });
  const raw = 'data: {"text":"中文结果"}\n\ndata: [DONE]\n\n';
  const output = journal.wrap(
    model,
    { messages: [] },
    { fetch: async () => new Response(raw, { status: 429 }) },
    { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'chat' },
    (options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const response = await options.fetch!('https://example.test', {
          method: 'POST',
          body: '{"messages":[]}',
        });
        expect(await response.text()).toBe(raw);
        stream.push({ type: 'done', reason: 'stop', message: fauxAssistantMessage('done') });
      })();
      return stream;
    },
  );
  expect((await output.result()).stopReason).toBe('stop');
  expect(observed.find((item) => item.event === 'http.response')?.data).toMatchObject({
    status: 429,
    attemptId: 1,
  });
  expect(
    observed
      .filter((item) => item.event === 'http.chunk')
      .map((item) => (item.data as { text: string }).text)
      .join(''),
  ).toBe(raw);
});
it('does not wait on a stuck persistence sink and preserves decision results', async () => {
  const journal = new MiaoModelCallJournal({ sink: { write: () => new Promise(() => {}) } });
  const result = await journal.decision(
    {},
    { sessionId: 's', workspaceId: 'w', purpose: 'classification' },
    { providerId: 'p', modelId: 'm', protocol: 'decision' },
    async () => ({ model: 'm', value: true, usage: { inputTokens: 1, outputTokens: 1 } }),
  );
  expect(result.value).toBe(true);
  expect(journal.list()[0].status).toBe('succeeded');
});

it('does not inject an unsupported fetch into Google adapters and marks the HTTP coverage gap', async () => {
  const model = { ...fixtureModel(), api: 'google-generative-ai' as const };
  const observed = vi.fn();
  const journal = new MiaoModelCallJournal({ sink: { write: async () => {}, observe: observed } });
  const output = journal.wrap(
    model,
    { messages: [] },
    {},
    { sessionId: session.id, workspaceId: session.workspaceId, purpose: 'chat' },
    (options) => {
      expect(options.fetch).toBeUndefined();
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message: fauxAssistantMessage('works') });
      return stream;
    },
  );
  expect((await output.result()).stopReason).toBe('stop');
  expect(observed).toHaveBeenCalledWith(
    expect.anything(),
    'http.capture-unavailable',
    expect.objectContaining({ api: 'google-generative-ai' }),
  );
});
it('retains provider-declared errors without turning them into successful call metadata', async () => {
  const journal = new MiaoModelCallJournal();
  const result = await journal.decision(
    {},
    { sessionId: 's', workspaceId: 'w', purpose: 'chat' },
    { providerId: 'p', modelId: 'm', protocol: 'test' },
    async () => ({
      model: 'm',
      errorMessage: 'provider stream failed',
      usage: { inputTokens: 1, outputTokens: 1 },
    }),
  );
  expect(result.errorMessage).toBe('provider stream failed');
  expect(journal.list()[0]).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_ERROR' });
});

it('preserves signed provider context through the native route instead of losing it in a canonical projection', async () => {
  const faux = fauxProvider({ api: 'anthropic-messages' });
  const models = createModels();
  models.setProvider(faux.provider);
  const route = faux.getModel();
  const context = {
    messages: [
      {
        ...fauxAssistantMessage([
          {
            type: 'thinking' as const,
            thinking: 'prior reasoning',
            thinkingSignature: 'opaque-signature',
          },
        ]),
        api: route.api,
      },
    ],
  };
  const received = vi.fn((request) => {
    expect(request.messages[0]).toMatchObject({
      content: [{ thinkingSignature: 'opaque-signature' }],
    });
    return fauxAssistantMessage('native continuation');
  });
  faux.setResponses([received]);
  const journal = new MiaoModelCallJournal();
  expect(
    await journal
      .stream(
        models,
        route,
        context,
        {},
        { sessionId: 'signed', workspaceId: 'workspace', purpose: 'chat' },
      )
      .result(),
  ).toMatchObject({ stopReason: 'stop', content: [{ text: 'native continuation' }] });
  expect(received).toHaveBeenCalledOnce();
  expect(journal.list()[0]).toMatchObject({ status: 'succeeded' });
});

it('does not report a stream error or completion when a pending read is cancelled', async () => {
  const events: string[] = [];
  let pulled = false;
  const body = new ReadableStream<Uint8Array>({
    pull() {
      pulled = true;
    },
    cancel() {},
  });
  const fetch = observeModelFetch(
    async () => new Response(body),
    (event) => events.push(event),
  );
  const response = await fetch('https://example.test');
  const reader = response.body!.getReader();
  const pending = reader.read();
  await vi.waitFor(() => expect(pulled).toBe(true));
  await reader.cancel();
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(events).toContain('http.cancel');
  expect(events).not.toContain('http.error');
  expect(events).not.toContain('http.end');
});
