import { expect, it, vi } from './vitest-compat';
import { openAIResponsesApi, type Model } from '../src/model/native';
it('explicitly disables the DeepSeek Responses default reasoning when off is requested', async () => {
  let body: Record<string, unknown> | undefined;
  const transport = vi.fn(async (_input: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({
        id: 'response',
        status: 'completed',
        output: [
          { type: 'message', id: 'message', content: [{ type: 'output_text', text: '42' }] },
        ],
        usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  const model: Model = {
    id: 'deepseek-flash',
    name: 'DeepSeek',
    provider: 'configured-provider',
    api: 'openai-responses',
    baseUrl: 'https://api.deepseek.com',
    reasoning: true,
    input: ['text'],
    contextWindow: 1048576,
    maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const result = await openAIResponsesApi()
    .streamSimple(
      model,
      { messages: [{ role: 'user', content: '6*7', timestamp: 1 }] },
      { reasoning: 'off', fetch: transport },
    )
    .result();
  expect(body?.reasoning).toEqual({ effort: 'none' });
  expect(result.stopReason).toBe('stop');
  expect(result.content).toEqual([expect.objectContaining({ type: 'text', text: '42' })]);
  expect(transport).toHaveBeenCalledOnce();
});
