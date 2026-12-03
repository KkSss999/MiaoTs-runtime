import { expect, it, vi } from './vitest-compat';
import { createOpenAIResponsesTokenCounter } from '../src/context/openai-responses-token-counter';
import { openAIResponsesApi } from '../src/model/native/providers/responses';
import { Type, type Context, type Model } from '../src/model/native';

const model: Model = {
  id: 'gpt-4o',
  name: 'Test',
  provider: 'provider-a',
  api: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1',
  reasoning: false,
  input: ['text', 'image'],
  contextWindow: 100_000,
  maxTokens: 1_000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const route = {
  providerId: model.provider,
  modelId: model.id,
  api: model.api,
  contextWindow: model.contextWindow,
  maxOutputTokens: 1000,
  thinkingLevel: 'off',
};
const context: Context = {
  systemPrompt: 'Host policy.',
  messages: [
    {
      role: 'user',
      timestamp: 1,
      content: [
        { type: 'text', text: 'Look.' },
        { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
      ],
    },
  ],
  tools: [
    { name: 'inspect', description: 'Inspect.', parameters: Type.Object({ item: Type.String() }) },
  ],
};

it('counts the same provider input, instructions and tools as the native Responses request', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init! });
    return new Response(
      JSON.stringify(
        String(url).endsWith('/input_tokens')
          ? { object: 'response.input_tokens', input_tokens: 321 }
          : {
              id: 'resp',
              model: model.id,
              status: 'completed',
              output: [],
              usage: { input_tokens: 321, output_tokens: 0, total_tokens: 321 },
            },
      ),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const counter = createOpenAIResponsesTokenCounter({
    model,
    route,
    apiKey: 'fixture-key',
    fetch: fakeFetch,
  });
  expect(counter).toBeDefined();
  expect(await counter!.countRequest(context)).toBe(321);
  await openAIResponsesApi()
    .streamSimple(model, context, {
      apiKey: 'fixture-key',
      fetch: fakeFetch,
      reasoning: 'off',
      maxTokens: 1000,
    })
    .result();
  expect(calls.map((call) => call.url)).toEqual([
    'https://api.openai.com/v1/responses/input_tokens',
    'https://api.openai.com/v1/responses',
  ]);
  const counted = JSON.parse(String(calls[0]!.init.body)),
    actual = JSON.parse(String(calls[1]!.init.body));
  for (const field of ['model', 'input', 'instructions', 'tools', 'reasoning'])
    expect(counted[field]).toEqual(actual[field]);
  expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer fixture-key');
});

it('does not infer official token-count support from a compatible protocol or an unbound route', () => {
  for (const altered of [
    { ...model, baseUrl: 'https://gateway.example/v1' },
    { ...model, api: 'openai-completions' },
    { ...model, samplingParams: { extra: true } },
  ])
    expect(
      createOpenAIResponsesTokenCounter({ model: altered, route, apiKey: 'fixture-key' }),
    ).toBeUndefined();
  expect(
    createOpenAIResponsesTokenCounter({
      model,
      route: { ...route, modelId: 'other' },
      apiKey: 'fixture-key',
    }),
  ).toBeUndefined();
});

it('rejects malformed and failed count responses without inventing an exact count', async () => {
  for (const response of [new Response('{}', { status: 200 }), new Response('', { status: 503 })]) {
    const counter = createOpenAIResponsesTokenCounter({
      model,
      route,
      apiKey: 'fixture-key',
      fetch: vi.fn(async () => response),
    })!;
    await expect(counter.countRequest(context)).rejects.toThrow(/OPENAI_INPUT_TOKEN_COUNT_/);
  }
});
