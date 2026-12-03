import { describe, expect, it } from './vitest-compat';
import { classifyAgentError } from '../src/foundation/contracts';
import { EnvAuthProvider, StaticAuthProvider } from '../src/model/auth-provider';
import { ProviderRegistry } from '../src/model/provider-registry';
import { ModelRegistry } from '../src/model/model-registry';
import { ToolRegistry } from '../src/tools/tool-registry';
import { createTestTools } from '../src/tools/test/test-tools';
import { adaptAgentEvent } from '../src/events/event-adapter';
import { MiaoAgentEventBus } from '../src/events/runtime-events';
import { MemoryAgentSessionStore } from '../src/sessions/session-store';
import { createInitialAgentState } from '../src/runtime/runtime-state';

describe('ProviderRegistry', () => {
  it('registers providers and builds a Models collection', () => {
    const registry = new ProviderRegistry();
    registry.registerBuiltins();
    expect(registry.list()).toEqual(expect.arrayContaining(['anthropic', 'openai', 'openrouter']));
    const models = registry.buildModels();
    expect(models.getProvider('anthropic')).toBeDefined();
    expect(models.getModels('anthropic').length).toBeGreaterThan(0);
  });
});

describe('ModelRegistry', () => {
  it('lists providers with configuration state and resolves models', async () => {
    const providers = new ProviderRegistry();
    providers.registerBuiltins();
    const auth = new StaticAuthProvider({ anthropic: 'sk-test' });
    const registry = new ModelRegistry(providers.buildModels(), auth);

    const list = await registry.providers();
    const anthropic = list.find((provider) => provider.id === 'anthropic');
    expect(anthropic?.configured).toBe(true);
    expect(list.find((provider) => provider.id === 'openai')?.configured).toBe(false);

    const model = registry.listModels('anthropic')[0];
    expect(registry.resolve({ providerId: 'anthropic', modelId: model.modelId })).toBeDefined();
    expect(registry.resolve({ providerId: 'anthropic', modelId: 'nope' })).toBeUndefined();
    expect(registry.hasModel({ providerId: 'unknown', modelId: 'x' })).toBe(false);
  });
});

describe('AgentAuthProvider', () => {
  it('reads provider keys from env and supports overrides', () => {
    const auth = new EnvAuthProvider({ ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: undefined });
    expect(auth.getApiKey('anthropic')).toBe('a');
    expect(auth.getApiKey('openai')).toBeUndefined();
    auth.setApiKey('openai', 'b');
    expect(auth.getApiKey('openai')).toBe('b');
    expect(auth.isConfigured('openai')).toBe(true);
  });
});

describe('ToolRegistry', () => {
  it('registers, looks up and rejects duplicates', () => {
    const registry = new ToolRegistry();
    registry.registerAll(createTestTools());
    expect(registry.names()).toEqual(
      expect.arrayContaining(['miao_test_echo', 'miao_test_add', 'miao_test_delay']),
    );
    expect(registry.has('miao_test_add')).toBe(true);
    expect(registry.get('miao_test_add')?.label).toBe('Add Numbers');
    expect(() => registry.register(registry.get('miao_test_add') as never)).toThrow(
      /TOOL_ALREADY_REGISTERED/,
    );
    registry.unregister('miao_test_add');
    expect(registry.has('miao_test_add')).toBe(false);
  });

  it('the add tool returns the sum', async () => {
    const tool = createTestTools().find((candidate) => candidate.name === 'miao_test_add');
    const result = await tool?.execute('id', { a: 173, b: 289 } as never);
    expect(result?.details).toEqual({ sum: 462 });
  });
});

describe('event adapter', () => {
  const ctx = {
    sessionId: 's1',
    runId: 'r1',
    now: () => 1000,
    toolStartedAt: new Map<string, number>(),
  };

  it('maps agent_start', () => {
    expect(adaptAgentEvent({ type: 'agent_start' }, ctx)).toEqual([
      { type: 'agent-started', at: 1000, sessionId: 's1', runId: 'r1' },
    ]);
  });

  it('maps text and thinking deltas', () => {
    const text = adaptAgentEvent(
      {
        type: 'message_update',
        message: { role: 'assistant', timestamp: 900 } as never,
        assistantMessageEvent: { type: 'text_delta', delta: 'He', contentIndex: 0 } as never,
      },
      ctx,
    );
    expect(text).toEqual([
      { type: 'text-delta', at: 1000, sentAt: 900, sessionId: 's1', runId: 'r1', delta: 'He' },
    ]);

    const thinking = adaptAgentEvent(
      {
        type: 'message_update',
        message: { role: 'assistant' } as never,
        assistantMessageEvent: {
          type: 'thinking_delta',
          delta: 'hmm',
          contentIndex: 0,
        } as never,
      },
      ctx,
    );
    expect(thinking[0].type).toBe('thinking-delta');
  });

  it('maps tool lifecycle and computes duration', () => {
    const localCtx = { ...ctx, toolStartedAt: new Map<string, number>() };
    const start = adaptAgentEvent(
      { type: 'tool_execution_start', toolCallId: 't1', toolName: 'miao_test_add', args: { a: 1 } },
      localCtx,
    );
    expect(start[0]).toMatchObject({ type: 'tool-started', toolName: 'miao_test_add' });

    const end = adaptAgentEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 't1',
        toolName: 'miao_test_add',
        result: { details: { sum: 2 } },
        isError: false,
      },
      { ...localCtx, now: () => 1050 },
    );
    expect(end[0]).toMatchObject({
      type: 'tool-completed',
      result: { sum: 2 },
      durationMs: 50,
    });
  });

  it('keeps the structured conflict outcome when a tool failure crosses the event boundary', () => {
    const events = adaptAgentEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 'conflict',
        toolName: 'file_write',
        result: {
          content: [{ type: 'text', text: 'Version changed' }],
          details: { state: 'conflict', current: null },
        },
        isError: true,
      } as never,
      { ...ctx, toolStartedAt: new Map<string, number>() },
    );
    expect(events[0]).toMatchObject({
      type: 'tool-failed',
      error: { details: { resultStatus: 'conflict' } },
    });
  });

  it('maps a failed tool to tool-failed', () => {
    const events = adaptAgentEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 't2',
        toolName: 'miao_test_echo',
        result: { content: [{ type: 'text', text: 'boom' }] },
        isError: true,
      },
      ctx,
    );
    expect(events[0]).toMatchObject({ type: 'tool-failed', toolName: 'miao_test_echo' });
  });

  it('keeps a malformed tool-use turn visible when it has no executable call', () => {
    const events = adaptAgentEvent(
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '' }],
          stopReason: 'toolUse',
        } as never,
      },
      ctx,
    );
    expect(events[0]).toMatchObject({
      type: 'message-completed',
      text: '',
      stopReason: 'toolUse',
    });
  });

  it('maps an errored assistant message to agent-failed', () => {
    const events = adaptAgentEvent(
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'rate limit exceeded',
        } as never,
      },
      ctx,
    );
    expect(events[0]).toMatchObject({
      type: 'agent-failed',
      error: { code: 'RATE_LIMITED' },
    });
  });
});

describe('error classification', () => {
  it('classifies common provider failures', () => {
    expect(classifyAgentError(new Error('401 unauthorized')).code).toBe('AUTH_ERROR');
    expect(classifyAgentError(new Error('429 too many requests')).code).toBe('RATE_LIMITED');
    expect(classifyAgentError(new Error('model not found')).code).toBe('MODEL_NOT_FOUND');
    expect(classifyAgentError(new Error('context length exceeded')).code).toBe('CONTEXT_TOO_LARGE');
    expect(classifyAgentError(new Error('fetch failed')).code).toBe('NETWORK_ERROR');
    expect(classifyAgentError(new Error('operation aborted')).code).toBe('ABORTED');
    expect(classifyAgentError(new Error('weird')).code).toBe('UNKNOWN');
  });

  it('separates an oversized request body from an unavailable provider and a full context', () => {
    const error = classifyAgentError(
      new Error('Provider HTTP 413: Failed to buffer the request body: length limit exceeded'),
    );
    expect(error).toMatchObject({ code: 'REQUEST_TOO_LARGE', details: { httpStatus: 413 } });
    // A status code is more specific than the body wording that happens to mention a length.
    expect(classifyAgentError(new Error('Provider HTTP 413: context length exceeded')).code).toBe(
      'REQUEST_TOO_LARGE',
    );
    expect(classifyAgentError(new Error('Provider HTTP 503: context length exceeded')).code).toBe(
      'CONTEXT_TOO_LARGE',
    );
    expect(classifyAgentError(new Error('Provider HTTP 503: upstream down')).code).toBe(
      'PROVIDER_UNAVAILABLE',
    );
  });

  it('treats an over-long context reported as a 400 invalid_request_error as a context problem', () => {
    const body = (message: string) =>
      `Provider HTTP 400: ${JSON.stringify({ error: { message, type: 'invalid_request_error' } })}`;
    expect(
      classifyAgentError(
        new Error(
          body("This model's maximum context length is 131072 tokens. You requested 150000."),
        ),
      ).code,
    ).toBe('CONTEXT_TOO_LARGE');
    // A bare refusal says nothing about the context and stays a rejected request.
    expect(
      classifyAgentError(
        new Error(body('The request was malformed or contained invalid parameters.')),
      ).code,
    ).toBe('PROVIDER_REQUEST_REJECTED');
  });

  it('names a foreign stream protocol instead of reporting an empty reply', () => {
    expect(
      classifyAgentError(
        new Error(
          'MODEL_PROTOCOL_MISMATCH: configured openai-completions, provider sent anthropic-messages.',
        ),
      ).code,
    ).toBe('MODEL_PROTOCOL_MISMATCH');
  });

  it('classifies a structured provider 400 and preserves its request ID', () => {
    const error = classifyAgentError(
      new Error(
        '400: {"message":"Content Exists Risk (request_id: de095d3f-eb86-421b-965b-738b3805704c)",' +
          '"type":"invalid_request_error","param":null,"code":"invalid_request_error"}',
      ),
    );

    expect(error).toMatchObject({
      code: 'PROVIDER_REQUEST_REJECTED',
      message: 'Content Exists Risk',
      details: {
        httpStatus: 400,
        upstreamCode: 'invalid_request_error',
        requestId: 'de095d3f-eb86-421b-965b-738b3805704c',
      },
    });
  });
});

describe('MemoryAgentSessionStore', () => {
  it('stores, loads, lists and deletes sessions', async () => {
    const store = new MemoryAgentSessionStore();
    const session = {
      id: 's1',
      workspaceId: 'w1',
      model: { providerId: 'faux', modelId: 'faux-1' },
      createdAt: 1,
      updatedAt: 1,
    };
    await store.save(session);
    expect(await store.load('s1')).toEqual(session);
    expect(await store.list()).toHaveLength(1);
    await store.delete('s1');
    expect(await store.load('s1')).toBeUndefined();
  });
});

describe('MiaoAgentEventBus', () => {
  it('fans out events and unsubscribes', () => {
    const bus = new MiaoAgentEventBus();
    const seen: string[] = [];
    const off = bus.subscribe((event) => seen.push(event.type));
    bus.emit({ type: 'agent-started', at: 1, sessionId: 's', runId: 'r' });
    off();
    bus.emit({ type: 'agent-idle', at: 2, sessionId: 's', state: {} as never });
    expect(seen).toEqual(['agent-started']);
  });
});

describe('runtime state', () => {
  it('creates an initial idle state', () => {
    expect(createInitialAgentState('s', { providerId: 'p', modelId: 'm' }, 5)).toEqual({
      sessionId: 's',
      status: 'idle',
      model: { providerId: 'p', modelId: 'm' },
      updatedAt: 5,
    });
  });
});

it('classifies SDK request timeouts as network failures rather than unknown tool failures', () => {
  expect(classifyAgentError(new Error('Request timed out.')).code).toBe('NETWORK_ERROR');
  expect(classifyAgentError(new Error('connect ETIMEDOUT')).code).toBe('NETWORK_ERROR');
});
