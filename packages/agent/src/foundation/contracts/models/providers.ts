// Framework dependency slice; preserves legacy persisted shapes during adoption.
/** Wire formats supported by model provider adapters. */
export const PROVIDER_API_FORMATS = [
  'anthropic-messages',
  'openai-completions',
  'openai-responses',
] as const;

export type ProviderApiFormat = (typeof PROVIDER_API_FORMATS)[number];

/** Main → Agent Runtime. The key never crosses into the Renderer. */
export interface AgentProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  apiFormat: ProviderApiFormat;
  enabled: boolean;
  apiKey?: string;
}
