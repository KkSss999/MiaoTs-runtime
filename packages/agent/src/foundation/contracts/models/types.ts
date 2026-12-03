// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { type ProviderApiFormat } from './providers';

/**
 * The shape of a model in Miao's DIY model library.
 *
 * Everything Miao knows about a model — context window, max output, modalities,
 * price, capabilities — lives in SQLite, seeded from structured templates. No
 * model fact is hardcoded in a component.
 */

export const MODEL_INPUT_MODALITIES = ['text', 'image', 'audio', 'file'] as const;

export type ModelInputModality = (typeof MODEL_INPUT_MODALITIES)[number];

export const MODEL_OUTPUT_MODALITIES = ['text', 'structured'] as const;

export type ModelOutputModality = (typeof MODEL_OUTPUT_MODALITIES)[number];

export const MODEL_CAPABILITIES = [
  /** Free-form chat completion. */
  'chat',
  /** Provider-native tool / function calling. */
  'tools',
  /** Structured output, not a chat model. */
  'structured-output',
  /** Vision input. */
  'vision',
  /** Emits reasoning / thinking tokens. */
  'reasoning',
] as const;

export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

/**
 * Whether Miao asks the provider to think.
 *
 * `'off'` (the default) explicitly disables provider-side reasoning for tasks:
 * a thinking model must not silently spend tokens and latency on it.
 */
export const MODEL_THINKING_POLICIES = ['off', 'provider-default'] as const;

export type ModelThinkingPolicy = (typeof MODEL_THINKING_POLICIES)[number];

export type ModelApi = ProviderApiFormat;

/** The resolved configuration the runtime actually uses. */
export interface EffectiveModelConfig {
  providerId: string;
  modelId: string;
  displayName: string;
  api: ModelApi;
  contextWindow: number;
  /** `null` means "let the provider choose". */
  maxOutputTokens: number | null;
  input: ModelInputModality[];
  output: ModelOutputModality[];
  capabilities: ModelCapability[];
  reasoning: boolean;
  thinking: ModelThinkingPolicy;
  pricePerMillion: { input: number; output: number };
  enabled: boolean;
  /** True when a user override changed context/max-output. */
  overridden: boolean;
}

/**
 * Observation budget derived from a model's context window.
 *
 * A single page observation must never be able to consume the window, so the
 * budget scales with the model rather than being a fixed constant.
 */
export function observationBudgetChars(contextWindow: number): number {
  // ~0.25 tokens per char; keep one observation under ~5% of the window,
  // clamped so a tiny model still gets a usable page and a huge one cannot
  // flood the transcript.
  const fromWindow = Math.floor(contextWindow * 0.2);
  return Math.max(4_000, Math.min(12_000, fromWindow));
}

/** A verified tokenizer for the resolved model; counts actual text tokens, never bytes. */
export interface TextTokenCounter {
  readonly id: string;
  count(text: string): number;
}
