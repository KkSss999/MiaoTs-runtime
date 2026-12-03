import { describe, expect, it } from './vitest-compat';
import {
  DEFAULT_MODEL_RETRY as DEFAULT_PROVIDER_RETRY,
  resolveRetryPolicy,
} from '../src/foundation/model/retry';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import type { MiaoAgentSession } from '../src/foundation/contracts';
import { defaultSettings } from '../src/foundation/contracts/settings';

/** A valid OpenAI-compatible SSE body carrying one text delta and a finish. */
function sseResponse(text = 'RECOVERED'): Response {
  const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
  const body = [
    chunk({
      id: 'c1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'mock',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    }),
    chunk({
      id: 'c1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'mock',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }),
    'data: [DONE]\n\n',
  ].join('');

  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

/**
 * A transport that fails the first `failures` requests with 429 and then
 * succeeds. `retry-after-ms: 1` keeps the test fast.
 */
function flakyFetch(failures: number): { fetch: typeof globalThis.fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls <= failures) {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
      });
    }
    return sseResponse();
  }) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls: () => calls };
}

function runtimeWith(fetchImpl: typeof globalThis.fetch, maxRetries?: number): AgentRuntime {
  return new AgentRuntime({
    includeTestTools: false,
    env: {
      OPENROUTER_API_KEY: 'test-key',
      MIAO_AGENT_PROVIDER: 'openrouter',
      MIAO_AGENT_MODEL: 'deepseek/deepseek-v4.1-flash',
    },
    modelCatalog: [
      {
        providerId: 'openrouter',
        modelId: 'deepseek/deepseek-v4.1-flash',
        displayName: 'DeepSeek V4.1 Flash',
        api: 'openai-completions',
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        input: ['text'],
        output: ['text'],
        capabilities: ['chat'],
        reasoning: false,
        thinking: 'off',
        pricePerMillion: { input: 0, output: 0 },
        enabled: true,
        overridden: false,
      },
    ],
    fetch: fetchImpl,
    ...(maxRetries !== undefined ? { retry: { maxRetries } } : {}),
  });
}

describe('provider retry policy', () => {
  it('defaults to two retries with a bounded provider delay', () => {
    expect(resolveRetryPolicy(undefined)).toEqual(DEFAULT_PROVIDER_RETRY);
    expect(DEFAULT_PROVIDER_RETRY.maxRetries).toBeGreaterThan(0);
  });

  it('accepts overrides and rejects nonsense', () => {
    expect(resolveRetryPolicy({ maxRetries: 5 }).maxRetries).toBe(5);
    expect(resolveRetryPolicy({ maxRetries: 0 }).maxRetries).toBe(0);
    expect(resolveRetryPolicy({ maxRetries: -1 }).maxRetries).toBe(
      DEFAULT_PROVIDER_RETRY.maxRetries,
    );
    expect(resolveRetryPolicy({ maxRetries: Number.NaN }).maxRetries).toBe(
      DEFAULT_PROVIDER_RETRY.maxRetries,
    );
    expect(resolveRetryPolicy({ maxRetries: 2.7 }).maxRetries).toBe(2);
  });
});

describe('retry against a failing provider', () => {
  it('retries a 429 and completes the turn', async () => {
    const transport = flakyFetch(1);
    const runtime = runtimeWith(transport.fetch);

    const session = (await runtime.execute('create-session', {
      workspaceId: 'ws_retry',
    })) as MiaoAgentSession;
    await runtime.execute('prompt', { sessionId: session.id, text: 'hello' });
    await runtime.manager.getAgent(session.id).waitForIdle();

    const state = (await runtime.execute('get-state', { sessionId: session.id })) as {
      status: string;
      usage?: { turns: number };
    };
    // The initial attempt plus one retry.
    expect(transport.calls()).toBe(2);
    expect(state.status).toBe('idle');
    expect(state.usage?.turns).toBe(1);
    await runtime.dispose();
  });

  it('gives up after the configured budget instead of retrying forever', async () => {
    const transport = flakyFetch(10);
    const runtime = runtimeWith(transport.fetch, 2);

    const session = (await runtime.execute('create-session', {
      workspaceId: 'ws_retry',
    })) as MiaoAgentSession;
    await runtime.execute('prompt', { sessionId: session.id, text: 'hello' });
    await runtime.manager.getAgent(session.id).waitForIdle();

    const state = (await runtime.execute('get-state', { sessionId: session.id })) as {
      status: string;
      error?: { code: string };
    };
    // 1 initial + 2 retries, then stop.
    expect(transport.calls()).toBe(3);
    expect(state.status).toBe('error');
    expect(state.error?.code).toBe('RATE_LIMITED');
    await runtime.dispose();
  });

  it('does not retry when the budget is zero', async () => {
    const transport = flakyFetch(1);
    const runtime = runtimeWith(transport.fetch, 0);

    const session = (await runtime.execute('create-session', {
      workspaceId: 'ws_retry',
    })) as MiaoAgentSession;
    await runtime.execute('prompt', { sessionId: session.id, text: 'hello' });
    await runtime.manager.getAgent(session.id).waitForIdle();

    expect(transport.calls()).toBe(1);
    await runtime.dispose();
  });

  it('stops retrying when the run is aborted', async () => {
    // Every attempt fails, and the delay is long enough to abort during it.
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after-ms': '30000' },
      });
    }) as unknown as typeof globalThis.fetch;

    const runtime = runtimeWith(fetchImpl, 5);
    const session = (await runtime.execute('create-session', {
      workspaceId: 'ws_retry',
    })) as MiaoAgentSession;

    await runtime.execute('prompt', { sessionId: session.id, text: 'hello' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    runtime.manager.getAgent(session.id).abort();
    await runtime.manager.getAgent(session.id).waitForIdle();

    const state = (await runtime.execute('get-state', { sessionId: session.id })) as {
      status: string;
    };
    // A 30s `retry-after` would outlive the test if the sleep were not
    // interruptible: that is the property being checked, not the count.
    expect(calls).toBe(1);
    expect(state.status).toBe('idle');
    await runtime.dispose();
  });

  it('fails immediately when the provider asks to wait longer than the cap', async () => {
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after-ms': '600000' },
      });
    }) as unknown as typeof globalThis.fetch;

    const runtime = runtimeWith(fetchImpl);
    const session = (await runtime.execute('create-session', {
      workspaceId: 'ws_retry',
    })) as MiaoAgentSession;
    await runtime.execute('prompt', { sessionId: session.id, text: 'hello' });
    await runtime.manager.getAgent(session.id).waitForIdle();

    const state = (await runtime.execute('get-state', { sessionId: session.id })) as {
      status: string;
      error?: { message: string };
    };
    expect(state.status).toBe('error');
    // The provider error is reported without another request or a retry delay.
    expect(state.error?.message).toContain('rate limited');
    expect(requests).toBe(1);
    await runtime.dispose();
  });
});

describe('settings drive the retry budget', () => {
  it('applies a pushed settings change to an already-open session', async () => {
    const transport = flakyFetch(10);
    const runtime = runtimeWith(transport.fetch, 0);

    const session = (await runtime.execute('create-session', {
      workspaceId: 'ws_settings',
    })) as MiaoAgentSession;

    // Nothing pushed yet, and the option says zero retries.
    await runtime.execute('prompt', { sessionId: session.id, text: 'first' });
    await runtime.manager.getAgent(session.id).waitForIdle();
    expect(transport.calls()).toBe(1);

    // Main pushes settings; the budget is read per request, so the open session
    // picks it up without being recreated.
    await runtime.execute('apply-settings', {
      // Spread over the defaults: the runtime validates settings strictly, so a
      // literal is a copy of the schema that breaks as `INVALID_COMMAND` the
      // moment a field is added.
      settings: {
        ...defaultSettings('/tmp/ridge-scope'),
        retry: { maxRetries: 2, maxRetryDelayMs: 60_000 },
        fileAccess: 'off',
      },
    });

    await runtime.execute('prompt', { sessionId: session.id, text: 'second' });
    await runtime.manager.getAgent(session.id).waitForIdle();
    // 1 more initial attempt plus 2 retries.
    expect(transport.calls()).toBe(4);

    const health = runtime.health();
    expect(health.retry).toEqual({ maxRetries: 2, maxRetryDelayMs: 60_000 });
    expect(health.scopeRoot).toBe('/tmp/ridge-scope');
    await runtime.dispose();
  });
});
