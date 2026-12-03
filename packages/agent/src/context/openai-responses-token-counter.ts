import type { RequestTokenCounter } from '../contracts';
import type { Model } from '../model/native/types';
import { openAIResponsesCountPayload } from '../model/native/providers/responses';
import type { CompactionRouteSnapshot } from './settings';

/** Exact preflight only for the official Responses endpoint and a known request route. */
export function createOpenAIResponsesTokenCounter(input: {
  model: Model;
  route: CompactionRouteSnapshot;
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): RequestTokenCounter | undefined {
  const { model, route } = input;
  let url: URL;
  try {
    url = new URL(model.baseUrl);
  } catch {
    return undefined;
  }
  if (
    model.api !== 'openai-responses' ||
    url.origin !== 'https://api.openai.com' ||
    url.pathname.replace(/\/+$/, '') !== '/v1' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !input.apiKey.trim() ||
    route.providerId !== model.provider ||
    route.modelId !== model.id ||
    route.api !== model.api ||
    Object.keys(model.samplingParams ?? {}).length > 0
  )
    return undefined;
  const endpoint = `${url.origin}/v1/responses/input_tokens`;
  return {
    id: `openai.responses.input_tokens/1:${model.provider}/${model.id}`,
    providerId: model.provider,
    modelId: model.id,
    async countRequest(context, signal) {
      signal?.throwIfAborted();
      const headers = new Headers({
        'content-type': 'application/json',
        authorization: `Bearer ${input.apiKey}`,
      });
      for (const [name, value] of Object.entries(model.headers ?? {})) {
        if (value === null) headers.delete(name);
        else if (value !== undefined) headers.set(name, value);
      }
      const body = openAIResponsesCountPayload(model, context, {
        reasoning: route.thinkingLevel as never,
        maxTokens: route.maxOutputTokens,
      });
      const timeout = AbortSignal.timeout(input.timeoutMs ?? 30_000);
      const response = await (input.fetch ?? fetch)(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) throw new Error(`OPENAI_INPUT_TOKEN_COUNT_FAILED: HTTP ${response.status}`);
      const result = (await response.json()) as { object?: unknown; input_tokens?: unknown };
      if (
        result.object !== 'response.input_tokens' ||
        !Number.isSafeInteger(result.input_tokens) ||
        Number(result.input_tokens) < 0
      )
        throw new Error('OPENAI_INPUT_TOKEN_COUNT_INVALID');
      return Number(result.input_tokens);
    },
  };
}
