import { describe, expect, it, vi } from './vitest-compat';
import { createAssistantMessageEventStream } from '../src/model/native/event-stream';
import {
  calculateCost,
  createModels,
  createProvider,
  emptyModelUsage,
} from '../src/model/native/models';
import { Type, validateToolArguments } from '../src/model/native/schema';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxThinking,
  fauxToolCall,
} from '../src/model/native/faux';
import type {
  AssistantMessageEvent,
  Context,
  Model,
  SimpleStreamOptions,
} from '../src/model/native/types';

const model: Model = {
  id: 'chat',
  name: 'Chat',
  provider: 'local',
  api: 'fixture',
  baseUrl: '',
  reasoning: true,
  input: ['text', 'image'],
  contextWindow: 8192,
  maxTokens: 1024,
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
};
const context: Context = { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] };
const completed = () => {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'done', reason: 'stop', message: fauxAssistantMessage('done') });
  return stream;
};

describe('native model event stream', () => {
  it('settles a result independently of iteration and drains the terminal event in order', async () => {
    const output = createAssistantMessageEventStream();
    const message = fauxAssistantMessage('hello');
    const iterator = output[Symbol.asyncIterator]();
    const waiting = iterator.next();
    output.push({ type: 'start', partial: message });
    await expect(waiting).resolves.toMatchObject({ done: false, value: { type: 'start' } });
    output.push({ type: 'done', reason: 'stop', message });
    await expect(output.result()).resolves.toBe(message);
    await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'done' } });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    output.push({ type: 'start', partial: message });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it('closes a producer EOF without a final result instead of leaving result pending', async () => {
    const output = createAssistantMessageEventStream();
    output.end();
    await expect(output.result()).rejects.toThrow('MODEL_STREAM_ENDED_WITHOUT_RESULT');
    await expect(output[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
  });

  it('cancels the producer and settles result when a consumer leaves before the terminal event', async () => {
    const cancel = vi.fn();
    const output = createAssistantMessageEventStream(cancel);
    output.push({ type: 'start', partial: fauxAssistantMessage('') });
    for await (const _event of output) break;
    expect(cancel).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'MODEL_STREAM_CONSUMER_CLOSED' }),
    );
    await expect(output.result()).rejects.toThrow('MODEL_STREAM_CONSUMER_CLOSED');
  });
});

describe('native tool schema validation', () => {
  it('validates nested required, unions and additional fields without modifying arguments', () => {
    const parameters = Type.Object(
      {
        version: Type.Union([
          Type.Literal('origin'),
          Type.Object(
            {
              versionId: Type.String({ minLength: 1 }),
              contentHash: Type.String({ pattern: '^[a-f0-9]{64}$' }),
            },
            { additionalProperties: false },
          ),
        ]),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      },
      { additionalProperties: false },
    );
    const tool = { name: 'restore', description: 'Restore a version', parameters };
    const args = { version: { versionId: 'v1', contentHash: 'a'.repeat(64) }, limit: 5 };
    expect(validateToolArguments(tool, { id: 'call', name: 'restore', arguments: args })).toBe(
      args,
    );
    expect(args).toEqual({ version: { versionId: 'v1', contentHash: 'a'.repeat(64) }, limit: 5 });
    for (const invalid of [
      {},
      { version: 'origin', limit: '5' },
      { version: 'origin', actor: 'forged' },
      { version: { versionId: 'v1', contentHash: 'invalid' } },
      { version: { versionId: 'v1', contentHash: 'a'.repeat(64), extra: true } },
    ]) {
      expect(() =>
        validateToolArguments(tool, { id: 'call', name: 'restore', arguments: invalid }),
      ).toThrow('TOOL_ARGUMENTS_INVALID');
    }
  });

  it('validates plain JSON schemas carried by Unsafe and checks the tool identity', () => {
    const tool = {
      name: 'record',
      description: 'Create a record',
      parameters: Type.Unsafe<{ kind: string }>({
        type: 'object',
        properties: { kind: { type: 'string', enum: ['read', 'write'] } },
        required: ['kind'],
        additionalProperties: false,
      }),
    };
    expect(
      validateToolArguments(tool, { id: 'one', name: tool.name, arguments: { kind: 'read' } }),
    ).toEqual({ kind: 'read' });
    expect(() =>
      validateToolArguments(tool, { id: 'one', name: tool.name, arguments: { kind: 'other' } }),
    ).toThrow();
    expect(() =>
      validateToolArguments(tool, { id: 'one', name: 'foreign', arguments: { kind: 'read' } }),
    ).toThrow('TOOL_NAME_MISMATCH');
  });
});

describe('native provider collection', () => {
  it('returns a synchronous stream while awaiting credentials and preserves header overrides', async () => {
    let authenticate!: () => void;
    const gate = new Promise<void>((resolve) => {
      authenticate = resolve;
    });
    const stream = vi.fn((_model: Model, _context: Context, _options?: SimpleStreamOptions) =>
      completed(),
    );
    const provider = createProvider({
      id: 'local',
      models: [model],
      headers: { 'X-Provider': 'default', 'X-Suppressed': 'default' },
      auth: {
        apiKey: {
          name: 'Host key',
          resolve: async () => {
            await gate;
            return { auth: { apiKey: 'fixture-key', headers: { 'X-Auth': 'resolved' } } };
          },
        },
      },
      api: { stream, streamSimple: stream },
    });
    const models = createModels();
    models.setProvider(provider);
    const output = models.streamSimple(model, context, {
      headers: { 'X-Provider': 'override', 'X-Suppressed': null },
    });
    expect(output.result).toBeTypeOf('function');
    expect(stream).not.toHaveBeenCalled();
    authenticate();
    await expect(output.result()).resolves.toMatchObject({ stopReason: 'stop' });
    expect(stream).toHaveBeenCalledWith(
      model,
      context,
      expect.objectContaining({
        apiKey: 'fixture-key',
        headers: {
          'X-Provider': 'override',
          'X-Suppressed': null,
          'X-Auth': 'resolved',
        },
      }),
    );
    expect(models.getModel('local', 'chat')).toEqual(model);
    models.deleteProvider('local');
    await expect(models.streamSimple(model, context).result()).resolves.toMatchObject({
      stopReason: 'error',
      errorMessage: expect.stringContaining('MODEL_PROVIDER_UNAVAILABLE'),
    });
  });

  it('uses each current catalog overlay and returns auth failures as terminal messages', async () => {
    const provider = createProvider({
      id: 'local',
      models: [model],
      auth: { apiKey: { name: 'key', resolve: () => undefined } },
      api: { stream: completed, streamSimple: completed },
    });
    const models = createModels();
    models.setProvider({ ...provider, getModels: () => [{ ...model, id: 'replacement' }] });
    expect(models.getModels('local').map((item) => item.id)).toEqual(['replacement']);
    await expect(models.streamSimple(model, context).result()).resolves.toMatchObject({
      stopReason: 'error',
      errorMessage: 'MODEL_AUTH_UNAVAILABLE: local',
    });
    expect(await models.getAvailable()).toEqual([]);
    models.clearProviders();
    expect(models.getProviders()).toEqual([]);
  });

  it('forwards cancellation when the collection consumer stops reading', async () => {
    let receivedSignal!: AbortSignal;
    const started = new Promise<void>((resolve) => {
      const run = (_model: Model, _context: Context, options: SimpleStreamOptions = {}) => {
        receivedSignal = options.signal!;
        const output = createAssistantMessageEventStream();
        output.push({ type: 'start', partial: fauxAssistantMessage('') });
        resolve();
        receivedSignal.addEventListener('abort', () => output.end());
        return output;
      };
      const models = createModels();
      models.setProvider(
        createProvider({
          id: 'local',
          models: [model],
          auth: { apiKey: { name: 'keyless', resolve: () => ({ auth: {} }) } },
          api: { stream: run, streamSimple: run },
        }),
      );
      const output = models.streamSimple(model, context);
      void (async () => {
        for await (const _event of output) break;
      })();
    });
    await started;
    await vi.waitFor(() => expect(receivedSignal.aborted).toBe(true));
  });

  it('surfaces catalog failures instead of presenting an empty model directory', () => {
    const provider = createProvider({
      id: 'local',
      models: [model],
      auth: { apiKey: { name: 'keyless', resolve: () => ({ auth: {} }) } },
      api: { stream: completed, streamSimple: completed },
    });
    const models = createModels();
    models.setProvider({
      ...provider,
      getModels: () => {
        throw new Error('CATALOG_UNREADABLE');
      },
    });
    expect(() => models.getModels('local')).toThrow('MODEL_CATALOG_UNAVAILABLE: local');
    expect(() => models.getModel('local', 'chat')).toThrow('MODEL_CATALOG_UNAVAILABLE: local');
  });
});

describe('native model cache costs', () => {
  it.each([
    { api: 'anthropic-messages', writeRate: 1.25, longTokens: 2, expected: 14 },
    { api: 'anthropic-messages', writeRate: 1.25, longTokens: 100, expected: 20 },
    { api: 'anthropic-messages', writeRate: 1.25, longTokens: -1, expected: 12.5 },
    { api: 'anthropic-messages', writeRate: 1.25, longRate: 3, longTokens: 2, expected: 16 },
    { api: 'openai-completions', writeRate: 1.25, longTokens: 2, expected: 12.5 },
    { api: 'anthropic-messages', writeRate: 0, longTokens: 2, expected: 0 },
    { api: 'anthropic-messages', writeRate: 0, longRate: 3, longTokens: 2, expected: 6 },
  ])(
    'accounts for a subset of long cache writes without double counting: %j',
    ({ api, writeRate, longRate, longTokens, expected }) => {
      const route: Model = {
        ...model,
        api,
        cost: {
          ...model.cost,
          cacheWrite: writeRate,
          ...(longRate !== undefined ? { cacheWrite1h: longRate } : {}),
        },
      };
      const usage = {
        ...emptyModelUsage(),
        cacheWrite: 10,
        cacheWrite1h: longTokens,
        totalTokens: 10,
      };
      const cost = calculateCost(route, usage);
      expect(cost.cacheWrite).toBeCloseTo(expected / 1_000_000, 12);
      expect(cost.total).toBe(cost.cacheWrite);
    },
  );
});

describe('native faux provider', () => {
  it('supports dynamic response factories that append the next response during a turn', async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const route = faux.getModel();
    faux.setResponses([
      (input) => {
        expect(input.messages).toEqual(context.messages);
        faux.appendResponses([fauxAssistantMessage('second reply')]);
        return fauxAssistantMessage(
          [fauxThinking('reasoning'), fauxToolCall('read', { id: 1 }, { id: 'call-one' })],
          { stopReason: 'toolUse' },
        );
      },
    ]);
    const output = models.streamSimple(route, context);
    const events: AssistantMessageEvent[] = [];
    for await (const event of output) events.push(event);
    expect(events.some((event) => event.type === 'thinking_delta')).toBe(true);
    expect(events.find((event) => event.type === 'toolcall_end')).toMatchObject({
      toolCall: { id: 'call-one', name: 'read', arguments: { id: 1 } },
    });
    expect(await output.result()).toMatchObject({
      api: route.api,
      provider: route.provider,
      model: route.id,
      stopReason: 'toolUse',
    });
    await expect(models.streamSimple(route, context).result()).resolves.toMatchObject({
      content: [{ type: 'text', text: 'second reply' }],
    });
    expect(faux.state.callCount).toBe(2);
    expect(faux.getPendingResponseCount()).toBe(0);
  });

  it('keeps synthetic cache counters disjoint and session scoped', async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const route = faux.getModel();
    faux.setResponses([
      fauxAssistantMessage('one'),
      fauxAssistantMessage('two'),
      fauxAssistantMessage('three'),
    ]);
    const first = await models.streamSimple(route, context, { sessionId: 'one' }).result();
    const second = await models.streamSimple(route, context, { sessionId: 'one' }).result();
    const separate = await models.streamSimple(route, context, { sessionId: 'two' }).result();
    expect(first.usage.cacheRead).toBe(0);
    expect(first.usage.cacheWrite).toBeGreaterThan(0);
    expect(second.usage.cacheRead).toBeGreaterThan(0);
    expect(separate.usage.cacheRead).toBe(0);
    for (const reply of [first, second, separate])
      expect(reply.usage.totalTokens).toBe(
        reply.usage.input + reply.usage.output + reply.usage.cacheRead + reply.usage.cacheWrite,
      );
    expect(fauxAssistantMessage('unused').usage.totalTokens).toBe(0);
  });

  it('retains partial generated content on cancellation and terminates the stream', async () => {
    const faux = fauxProvider({ tokensPerSecond: 20_000, tokenSize: { min: 1, max: 1 } });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('abcdefghijklmnopqrstuvwx')]);
    const controller = new AbortController();
    const output = models.streamSimple(faux.getModel(), context, { signal: controller.signal });
    for await (const event of output)
      if (event.type === 'text_delta') controller.abort(new Error('STOP_NOW'));
    await expect(output.result()).resolves.toMatchObject({
      stopReason: 'aborted',
      content: [{ type: 'text', text: 'abcd' }],
    });
  });

  it('estimates image modality independently of its base64 length', async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const visual: Context = {
      messages: [
        {
          role: 'user',
          timestamp: 1,
          content: [{ type: 'image', data: 'a'.repeat(1_000_000), mimeType: 'image/png' }],
        },
      ],
    };
    const reply = await models.streamSimple(faux.getModel(), visual).result();
    expect(reply.usage.input).toBeGreaterThan(1200);
    expect(reply.usage.input).toBeLessThan(2000);
  });

  it('keeps deferred submission identity through polling and explicit cancellation', async () => {
    const faux = fauxProvider({ deferred: { pendingFetches: 1 } });
    const models = createModels();
    models.setProvider(faux.provider);
    const route = faux.getModel();
    faux.setResponses([
      fauxAssistantMessage('deferred done'),
      fauxAssistantMessage('must not execute'),
    ]);
    const scoped: Context = {
      ...context,
      tools: [{ name: 'read', description: 'read', parameters: Type.Object({}) }],
    };
    const submitted = await models.streamSimple(route, scoped, { deferred: true }).result();
    expect(submitted.stopReason).toBe('deferred');
    await expect(models.fetchDeferred(route, submitted.deferred!)).resolves.toMatchObject({
      stopReason: 'deferred',
    });
    await expect(models.fetchDeferred(route, submitted.deferred!)).resolves.toMatchObject({
      stopReason: 'stop',
      content: [{ text: 'deferred done' }],
    });
    const cancelled = await models.streamSimple(route, context, { deferred: true }).result();
    await models.cancelDeferred(route, cancelled.deferred!);
    await expect(models.fetchDeferred(route, cancelled.deferred!)).resolves.toMatchObject({
      stopReason: 'aborted',
    });
    expect(faux.state.cancelledDeferred).toEqual([cancelled.deferred]);
  });
});
