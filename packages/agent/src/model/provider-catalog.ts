import type { Model, Provider } from './native/index';
import { type EffectiveModelConfig } from '../foundation/contracts/models/index';

type CatalogApi = 'anthropic-messages' | 'openai-completions' | 'openai-responses';

/**
 * Turn a model-library entry into a native `Model`.
 *
 * The provider keeps its own adapter (`stream` / `streamSimple` / auth); only
 * the catalog changes. That is what lets Miao register a model the built-in catalog
 * has never heard of, and lets the user change its context window / max output
 * from SQLite without a code change.
 */
/**
 * OpenRouter's unified reasoning control. When a Miao model is set to
 * `thinking: 'off'` we send `reasoning: { enabled: false }` so a thinking model
 * does not silently spend tokens and latency on it.
 */
export function reasoningOffSamplingParams(
  entry: EffectiveModelConfig,
  providerId: string,
  existing: Model<CatalogApi> | undefined,
): Record<string, unknown> | undefined {
  if (entry.thinking !== 'off' || providerId !== 'openrouter') return undefined;
  return { ...(existing?.samplingParams ?? {}), reasoning: { enabled: false } };
}

export function buildCatalogModel(
  entry: EffectiveModelConfig,
  existing: Model<CatalogApi> | undefined,
  provider: Provider,
): Model<CatalogApi> {
  const samplingParams = reasoningOffSamplingParams(entry, provider.id, existing);
  return {
    id: entry.modelId,
    name: entry.displayName,
    api: entry.api,
    provider: provider.id,
    baseUrl: existing?.baseUrl ?? provider.baseUrl ?? '',
    reasoning: entry.reasoning,
    input: entry.input.filter(
      (modality): modality is 'text' | 'image' => modality === 'text' || modality === 'image',
    ),
    cost: {
      input: entry.pricePerMillion.input,
      output: entry.pricePerMillion.output,
      cacheRead: existing?.cost.cacheRead ?? 0,
      cacheWrite: existing?.cost.cacheWrite ?? 0,
    },
    ...(samplingParams ? { samplingParams } : {}),
    contextWindow: entry.contextWindow,
    // Model maxTokens requires a number. `null` in the library means "no published cap", so
    // fall back to the context window rather than inventing a smaller one.
    maxTokens: entry.maxOutputTokens ?? entry.contextWindow,
  };
}

/**
 * Overlay a model library catalog onto a provider's own catalog.
 *
 * Entries replace matching models, add unknown ones, and `enabled: false`
 * removes a model from the provider entirely.
 */
export function mergeProviderCatalog(
  base: Provider,
  entries: readonly EffectiveModelConfig[],
): Provider {
  const merged = new Map<string, Model<CatalogApi>>();
  for (const model of base.getModels()) {
    merged.set(model.id, model as Model<CatalogApi>);
  }

  for (const entry of entries) {
    if (!entry.enabled) {
      merged.delete(entry.modelId);
      continue;
    }
    merged.set(entry.modelId, buildCatalogModel(entry, merged.get(entry.modelId), base));
  }

  return { ...base, getModels: () => [...merged.values()] };
}
