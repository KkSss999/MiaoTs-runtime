import { createProvider, type Model, type Provider, type ProviderStreams } from './native';
import { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from './native/providers';
import {
  type AgentProviderConfig,
  type EffectiveModelConfig,
  type ProviderApiFormat,
} from '../foundation/contracts/models/index';

const MIAO_USER_AGENT = 'Miao';

function modelFor(
  provider: AgentProviderConfig,
  entry: EffectiveModelConfig,
): Model<ProviderApiFormat> {
  const api = entry.api;
  const input = entry.input.filter(
    (modality): modality is 'text' | 'image' => modality === 'text' || modality === 'image',
  );
  return {
    id: entry.modelId,
    name: entry.displayName,
    api,
    provider: provider.id,
    baseUrl: provider.baseUrl,
    reasoning: entry.reasoning,
    input: input.length > 0 ? input : ['text'],
    cost: {
      input: entry.pricePerMillion.input,
      output: entry.pricePerMillion.output,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxOutputTokens ?? 256_000,
    headers: { 'User-Agent': MIAO_USER_AGENT },
  } as Model<ProviderApiFormat>;
}

function streamsFor(api: ProviderApiFormat): ProviderStreams {
  switch (api) {
    case 'anthropic-messages':
      return anthropicMessagesApi();
    case 'openai-responses':
      return openAIResponsesApi();
    case 'openai-completions':
    default:
      return openAICompletionsApi();
  }
}

/** Build a user-owned connection without knowing its vendor name. */
export function createMiaoUserProvider(
  provider: AgentProviderConfig,
  entries: EffectiveModelConfig[],
): Provider {
  const api = provider.apiFormat;
  return createProvider({
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    headers: { 'User-Agent': MIAO_USER_AGENT },
    auth: {
      apiKey: {
        name: `${provider.name} API key`,
        resolve: async ({ signal, credential }) => {
          signal.throwIfAborted();
          const key = credential?.key ?? provider.apiKey;
          return key ? { auth: { apiKey: key }, source: 'Miao secure storage' } : undefined;
        },
      },
    },
    models: entries.filter((entry) => entry.enabled).map((entry) => modelFor(provider, entry)),
    api: { [api]: streamsFor(api) } as Partial<Record<ProviderApiFormat, ProviderStreams>>,
  });
}
