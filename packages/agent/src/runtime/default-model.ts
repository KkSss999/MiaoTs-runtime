import type {
  AgentProviderConfig,
  EffectiveModelConfig,
  MiaoModelConfig,
} from '../foundation/contracts/index';
import { AgentRuntimeError } from '../errors/agent-errors';

/**
 * Everything the default-model decision may read. It is all lookup: which connections the
 * user created and which of them carry a key, what the model library says, what the Host
 * selected explicitly, and the developer-only environment fallbacks.
 */
export interface DefaultModelSource {
  /** Explicit selections, most specific first: the Host option, then the applied settings. */
  defaults(): readonly (MiaoModelConfig | undefined)[];
  connections: {
    /** No user connection at all: the only state in which legacy environment providers apply. */
    readonly isEmpty: boolean;
    readonly knownIds: ReadonlySet<string>;
    isKnown(providerId: string): boolean;
    isConfigured(providerId: string): boolean;
    provider(providerId: string): AgentProviderConfig | undefined;
  };
  /** The model library is the only source of a model the user did not name. */
  catalog: {
    readonly hasCatalog: boolean;
    hasModel(model: MiaoModelConfig): boolean;
    libraryModels(providerId: string): readonly EffectiveModelConfig[];
    providerIds(): readonly string[];
  };
  apiKey(providerId: string): Promise<string | undefined> | string | undefined;
  faux: boolean;
  env: NodeJS.ProcessEnv;
}

/**
 * Which model a session uses when nothing named one.
 *
 * The rule is deliberately not "ask the provider for its first model": that list is hundreds of
 * entries long and picking from it would bill the user for a model they never chose. Only the
 * model library, an explicit selection, or a developer-only environment override may answer.
 */
export function resolveDefaultModel(source: DefaultModelSource): MiaoModelConfig {
  const env = source.env;
  for (const candidate of source.defaults()) {
    if (!candidate || !source.catalog.hasModel(candidate)) continue;
    if (candidate.providerId === 'faux' && source.faux) return candidate;

    const userProvider = source.connections.provider(candidate.providerId);
    if (userProvider) {
      const libraryEntry = source.catalog
        .libraryModels(candidate.providerId)
        .find(
          (entry) =>
            entry.modelId === candidate.modelId &&
            entry.enabled &&
            entry.capabilities.includes('chat'),
        );
      if (
        userProvider.enabled &&
        source.connections.isConfigured(candidate.providerId) &&
        libraryEntry
      ) {
        return candidate;
      }
      continue;
    }

    // Built-in/env models remain available only to developer builds. A stale
    // persisted default must never resurrect one in the BYOK product build.
    const apiKey = source.apiKey(candidate.providerId);
    if (
      source.connections.isEmpty &&
      env.MIAO_AGENT_LEGACY_ENV !== '0' &&
      typeof apiKey === 'string' &&
      apiKey.length > 0
    ) {
      return candidate;
    }
  }

  // The environment override remains only as a developer/test migration
  // path. Once the user has created a Provider connection, the product-owned
  // catalog wins and environment variables cannot silently override it.
  if (
    source.connections.isEmpty &&
    env.MIAO_AGENT_LEGACY_ENV !== '0' &&
    env.MIAO_AGENT_PROVIDER &&
    env.MIAO_AGENT_MODEL
  ) {
    return {
      providerId: env.MIAO_AGENT_PROVIDER,
      modelId: env.MIAO_AGENT_MODEL,
    };
  }
  if (source.faux) {
    return { providerId: 'faux', modelId: 'faux-1' };
  }

  // Pick from the model library only. Prefer a model that can actually chat,
  // so a fresh install works without naming one.
  const orderedProviderIds = [
    ...source.connections.knownIds,
    ...source.catalog.providerIds().filter((providerId) => !source.connections.isKnown(providerId)),
  ];
  for (const providerId of orderedProviderIds) {
    if (!source.connections.isKnown(providerId) && env.MIAO_AGENT_LEGACY_ENV === '0') continue;
    if (!source.connections.isKnown(providerId) && !source.apiKey(providerId)) continue;
    const chatModel = source.catalog
      .libraryModels(providerId)
      .find((entry) => entry.enabled && entry.capabilities.includes('chat'));
    if (chatModel) {
      const config: MiaoModelConfig = {
        providerId: chatModel.providerId,
        modelId: chatModel.modelId,
        thinkingLevel: 'off',
      };
      if (source.connections.isKnown(providerId) && !source.connections.isConfigured(providerId))
        continue;
      if (source.catalog.hasModel(config)) return config;
    }
  }

  throw new AgentRuntimeError(
    'MODEL_NOT_FOUND',
    source.catalog.hasCatalog
      ? 'No usable chat model in the model library'
      : 'No model library loaded and no explicit model configured',
  );
}
