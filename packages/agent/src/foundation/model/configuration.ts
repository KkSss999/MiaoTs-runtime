// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { type EffectiveModelConfig } from '../contracts/models/index';

import type { ModelProtocol } from './canonical';

/**
 * A resolved model configuration.
 *
 * The authority is the host-supplied model catalog: model-system never
 * invents a model id, a context window or a price. This interface is the narrow
 * projection of `EffectiveModelConfig` that a call needs; `endpoint` is a label
 * for diagnostics only, because the transport resolves the real URL and
 * credential.
 */
export interface ModelConfiguration {
  providerId: string;
  modelId: string;
  protocol: ModelProtocol;
  maxOutputTokens?: number | null;
  reasoning?: boolean;
  pricePerMillion?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  endpoint?: string;
}

export interface ModelConfigurationSource {
  resolve(request: {
    providerId: string;
    modelId: string;
  }): Promise<ModelConfiguration | undefined> | ModelConfiguration | undefined;
}

export function fromEffectiveModelConfig(
  entry: EffectiveModelConfig,
  options: { endpoint?: string } = {},
): ModelConfiguration {
  return {
    providerId: entry.providerId,
    modelId: entry.modelId,
    protocol: entry.api,
    maxOutputTokens: entry.maxOutputTokens,
    reasoning: entry.reasoning,
    pricePerMillion: {
      input: entry.pricePerMillion.input,
      output: entry.pricePerMillion.output,
      cacheRead: 0,
      cacheWrite: 0,
    },
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
  };
}

/**
 * Adapt a model library (or any object with the same `effective` lookup).
 *
 * The parameter is structural on purpose: model-library owns the catalog and
 * its SQLite schema, model-system only needs the resolved row. Nothing here
 * opens a database or reads credentials.
 */
export function createModelLibraryConfigurationSource(
  library: { effective(providerId: string, modelId: string): EffectiveModelConfig | undefined },
  options: { endpoint?: (entry: EffectiveModelConfig) => string | undefined } = {},
): ModelConfigurationSource {
  return {
    resolve({ providerId, modelId }) {
      const entry = library.effective(providerId, modelId);
      if (!entry) return undefined;
      const endpoint = options.endpoint?.(entry);
      return fromEffectiveModelConfig(entry, endpoint ? { endpoint } : {});
    },
  };
}

/** A fixed configuration table, for tests and for single-connection callers. */
export function createStaticConfigurationSource(
  entries: readonly ModelConfiguration[],
): ModelConfigurationSource {
  const key = (providerId: string, modelId: string): string => providerId + '\u0000' + modelId;
  const table = new Map(entries.map((entry) => [key(entry.providerId, entry.modelId), entry]));
  return {
    resolve({ providerId, modelId }) {
      return table.get(key(providerId, modelId));
    },
  };
}
