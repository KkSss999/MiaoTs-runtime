import { createProvider, type Provider } from './models';
import type { Model, ProviderHeaders, ProviderStreams } from './types';
import { anthropicMessagesApi } from './providers/anthropic';
import { openAICompletionsApi } from './providers/completions';
import { openAIResponsesApi } from './providers/responses';
export { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi };

export interface BuiltinProviderOptions {
  baseUrl?: string;
  headers?: ProviderHeaders;
  models?: readonly Model[];
}
const keys: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  moonshotai: 'MOONSHOT_API_KEY',
};

/** Only legacy script defaults are registered. The host's explicit catalog owns production models. */
function legacyModels(id: string, baseUrl: string): Model[] {
  // Compatibility defaults, not model discovery or a current availability promise.
  // GPT-4o mini: https://developers.openai.com/api/docs/models/gpt-4o-mini
  // Legacy Haiku: https://platform.claude.com/docs/en/about-claude/model-deprecations
  // Kimi context: https://www.kimi.ai/help/kimi-api/api-troubleshooting
  // Unknown legacy rates are zero placeholders; the model-call journal treats them as unavailable estimates.
  const common = {
    provider: id,
    baseUrl,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (id === 'openai')
    return [
      {
        ...common,
        id: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        api: 'openai-completions',
        input: ['text', 'image'],
        contextWindow: 128000,
        maxTokens: 16384,
        cost: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
      },
    ];
  if (id === 'anthropic')
    return [
      {
        ...common,
        id: 'claude-3-5-haiku-latest',
        name: 'Claude 3.5 Haiku (legacy)',
        api: 'anthropic-messages',
        input: ['text', 'image'],
        contextWindow: 200000,
        maxTokens: 8192,
      },
    ];
  // 32768 is the retained legacy request output ceiling; the host may supply a different published cap.
  if (id === 'moonshotai')
    return [
      {
        ...common,
        id: 'kimi-k2-turbo-preview',
        name: 'Kimi K2 Turbo (legacy)',
        api: 'openai-completions',
        input: ['text'],
        contextWindow: 262144,
        maxTokens: 32768,
        compat: {
          maxTokensField: 'max_tokens',
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
        },
      },
    ];
  return [];
}
function builtin(
  id: string,
  name: string,
  base: string,
  api: Record<string, ProviderStreams>,
  options: BuiltinProviderOptions = {},
): Provider {
  const baseUrl = options.baseUrl ?? base;
  const bind = (streams: ProviderStreams): ProviderStreams => {
    const input = (settings: Parameters<ProviderStreams['stream']>[2]) => ({
      ...settings,
      headers: { ...options.headers, ...settings?.headers },
      apiKey: settings?.apiKey ?? settings?.env?.[keys[id]!] ?? process.env[keys[id]!],
    });
    return {
      stream: (model, context, settings) => streams.stream(model, context, input(settings)),
      streamSimple: (model, context, settings) =>
        streams.streamSimple(model, context, input(settings)),
    };
  };
  return createProvider({
    id,
    name,
    baseUrl,
    headers: options.headers,
    models: options.models ?? legacyModels(id, baseUrl),
    auth: {
      apiKey: {
        name: `${name} API key`,
        resolve: async ({ signal, credential, env }) => {
          signal.throwIfAborted();
          const key = credential?.key ?? env?.[keys[id]!] ?? process.env[keys[id]!];
          return key
            ? { auth: { apiKey: key }, source: 'Host credential or environment' }
            : undefined;
        },
      },
    },
    api: Object.fromEntries(
      Object.entries(api).map(([protocol, streams]) => [protocol, bind(streams)]),
    ),
  });
}
export function anthropicProvider(options: BuiltinProviderOptions = {}): Provider {
  return builtin(
    'anthropic',
    'Anthropic',
    'https://api.anthropic.com/v1',
    { 'anthropic-messages': anthropicMessagesApi() },
    options,
  );
}
export function openaiProvider(options: BuiltinProviderOptions = {}): Provider {
  return builtin(
    'openai',
    'OpenAI',
    'https://api.openai.com/v1',
    { 'openai-completions': openAICompletionsApi(), 'openai-responses': openAIResponsesApi() },
    options,
  );
}
export function openrouterProvider(options: BuiltinProviderOptions = {}): Provider {
  return builtin(
    'openrouter',
    'OpenRouter',
    'https://openrouter.ai/api/v1',
    { 'openai-completions': openAICompletionsApi() },
    options,
  );
}
export function moonshotaiProvider(options: BuiltinProviderOptions = {}): Provider {
  return builtin(
    'moonshotai',
    'Moonshot AI',
    'https://api.moonshot.ai/v1',
    { 'openai-completions': openAICompletionsApi() },
    options,
  );
}
