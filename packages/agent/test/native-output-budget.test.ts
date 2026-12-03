import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it as concurrentIt } from './vitest-compat';
import {
  anthropicMessagesApi,
  openAICompletionsApi,
  openAIResponsesApi,
} from '../src/model/native/providers';
import type { Model, SimpleStreamOptions } from '../src/model/native/types';

// One module-scoped teardown list: these tests must not overlap under `bun test --concurrent`.
const it = concurrentIt.serial;
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});
async function fixture(api: string, field: string) {
  const requests: Array<Record<string, any>> = [];
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (part) => parts.push(Buffer.from(part)));
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(parts).toString()));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(
          api === 'anthropic-messages'
            ? { id: 'message', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' }
            : api === 'openai-responses'
              ? { id: 'response', status: 'completed', output: [] }
              : {
                  id: 'chat',
                  choices: [{ index: 0, message: { content: 'done' }, finish_reason: 'stop' }],
                },
        ),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
  const model: Model = {
    id: 'budget-model',
    name: 'Budget model',
    provider: 'fixture',
    api,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    reasoning: true,
    input: ['text'],
    contextWindow: 8192,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(field === 'max_completion_tokens' ? { compat: { maxTokensField: field } } : {}),
  };
  const streams =
    api === 'anthropic-messages'
      ? anthropicMessagesApi()
      : api === 'openai-responses'
        ? openAIResponsesApi()
        : openAICompletionsApi();
  const run = (options: SimpleStreamOptions = {}, route = model) =>
    streams
      .streamSimple(
        route,
        { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] },
        options,
      )
      .result();
  return { model, requests, run };
}
const routes = [
  ['anthropic-messages', 'max_tokens'],
  ['openai-completions', 'max_tokens'],
  ['openai-completions', 'max_completion_tokens'],
  ['openai-responses', 'max_output_tokens'],
] as const;

describe('final native HTTP output allowance', () => {
  it.each(routes)('bounds %s %s by the known model cap', async (api, field) => {
    const f = await fixture(api, field);
    const result = await f.run({ maxTokens: 256, reasoning: 'off' }, { ...f.model, maxTokens: 64 });
    expect(result.stopReason).toBe('stop');
    expect(f.requests[0]?.[field]).toBe(64);
  });

  it.each(routes)(
    'rejects an onPayload enlargement before HTTP dispatch for %s %s',
    async (api, field) => {
      const f = await fixture(api, field);
      const result = await f.run({
        maxTokens: 128,
        reasoning: 'off',
        onPayload: (body) => ({ ...(body as object), [field]: 256 }),
      });
      expect(result.stopReason).toBe('error');
      expect(result.errorMessage).toContain('MODEL_OUTPUT_LIMIT_INVALID');
      expect(f.requests).toEqual([]);
    },
  );

  it.each([
    ['openai-completions', 'max_tokens', 'model'],
    ['openai-completions', 'max_tokens', 'request'],
    ['openai-responses', 'max_output_tokens', 'model'],
    ['openai-responses', 'max_output_tokens', 'request'],
  ] as const)(
    'rejects a samplingParams enlargement for %s from %s/%s',
    async (api, field, owner) => {
      const f = await fixture(api, field),
        samplingParams = { [field]: 1024 };
      const result = await f.run(
        { maxTokens: 128, reasoning: 'off', ...(owner === 'request' ? { samplingParams } : {}) },
        owner === 'model' ? { ...f.model, samplingParams } : f.model,
      );
      expect(result.stopReason).toBe('error');
      expect(result.errorMessage).toContain('MODEL_OUTPUT_LIMIT_INVALID');
      expect(f.requests).toEqual([]);
    },
  );

  it.each([0, null, 1.5, undefined])(
    'rejects an invalid final cap %s before dispatch',
    async (invalid) => {
      const f = await fixture('openai-responses', 'max_output_tokens');
      const result = await f.run({
        maxTokens: 128,
        onPayload: (body) => ({ ...(body as object), max_output_tokens: invalid }),
      });
      expect(result.stopReason).toBe('error');
      expect(f.requests).toEqual([]);
    },
  );

  it('rejects competing output fields instead of choosing a weaker one', async () => {
    const f = await fixture('openai-completions', 'max_tokens');
    const result = await f.run({
      maxTokens: 128,
      onPayload: (body) => ({ ...(body as object), max_completion_tokens: 128 }),
    });
    expect(result.errorMessage).toContain('MODEL_OUTPUT_LIMIT_CONFLICT');
    expect(f.requests).toEqual([]);
  });

  it('checks the actual serialized toJSON result', async () => {
    const f = await fixture('openai-responses', 'max_output_tokens');
    const result = await f.run({
      maxTokens: 128,
      onPayload: (body) => ({
        ...(body as object),
        toJSON: () => ({ ...(body as object), max_output_tokens: 1024 }),
      }),
    });
    expect(result.errorMessage).toContain('MODEL_OUTPUT_LIMIT_INVALID');
    expect(f.requests).toEqual([]);
  });

  it('keeps a valid smaller allowance and unrelated custom payload fields', async () => {
    const f = await fixture('openai-responses', 'max_output_tokens');
    const result = await f.run({
      maxTokens: 128,
      onPayload: (body) => ({
        ...(body as object),
        max_output_tokens: 64,
        custom: { routing: 'preserved' },
      }),
    });
    expect(result.stopReason).toBe('stop');
    expect(f.requests[0]).toMatchObject({
      max_output_tokens: 64,
      custom: { routing: 'preserved' },
    });
  });

  it('requires an explicit allowance when the model cap is unknown', async () => {
    const f = await fixture('openai-responses', 'max_output_tokens'),
      unknown = { ...f.model, maxTokens: 0 };
    const refused = await f.run({}, unknown);
    expect(refused.errorMessage).toContain('MODEL_OUTPUT_LIMIT_UNAVAILABLE');
    expect(f.requests).toEqual([]);
    const allowed = await f.run({ maxTokens: 128 }, unknown);
    expect(allowed.stopReason).toBe('stop');
    expect(f.requests[0]?.max_output_tokens).toBe(128);
    expect(unknown.maxTokens).toBe(0);
  });
});

describe('bounded Anthropic thinking', () => {
  it.each([undefined, 8192])(
    'shrinks manual thinking within the caller cap without increasing max_tokens (custom=%s)',
    async (custom) => {
      const f = await fixture('anthropic-messages', 'max_tokens');
      const result = await f.run({
        maxTokens: 1500,
        reasoning: 'high',
        ...(custom !== undefined ? { thinkingBudgets: { high: custom } } : {}),
      });
      expect(result.stopReason).toBe('stop');
      expect(f.requests[0]).toMatchObject({
        max_tokens: 1500,
        thinking: { type: 'enabled', budget_tokens: 1499 },
      });
    },
  );

  it('refuses manual thinking when the output allowance cannot hold its minimum budget', async () => {
    const f = await fixture('anthropic-messages', 'max_tokens');
    const result = await f.run({ maxTokens: 1024, reasoning: 'low' });
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('above 1024');
    expect(f.requests).toEqual([]);
  });

  it.each([1023, Number.NaN])(
    'refuses an invalid manual budget %s before HTTP dispatch',
    async (budget) => {
      const f = await fixture('anthropic-messages', 'max_tokens');
      const result = await f.run({
        maxTokens: 2048,
        reasoning: 'low',
        thinkingBudgets: { low: budget },
      });
      expect(result.stopReason).toBe('error');
      expect(result.errorMessage).toContain('ANTHROPIC_THINKING_BUDGET_INVALID');
      expect(f.requests).toEqual([]);
    },
  );

  it('keeps adaptive thinking within both the caller and model cap', async () => {
    const f = await fixture('anthropic-messages', 'max_tokens');
    const result = await f.run(
      { maxTokens: 256, reasoning: 'low' },
      { ...f.model, maxTokens: 128, samplingParams: { thinking: { type: 'adaptive' } } },
    );
    expect(result.stopReason).toBe('stop');
    expect(f.requests[0]).toMatchObject({
      max_tokens: 128,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    });
  });

  it('rechecks a hook-modified thinking budget against the final output allowance', async () => {
    const f = await fixture('anthropic-messages', 'max_tokens');
    const result = await f.run({
      maxTokens: 2048,
      reasoning: 'low',
      onPayload: (body) => ({ ...(body as object), max_tokens: 1024 }),
    });
    expect(result.errorMessage).toContain('ANTHROPIC_THINKING_BUDGET_INVALID');
    expect(f.requests).toEqual([]);
  });
});
