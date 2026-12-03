import type { AgentProviderConfig } from '../foundation/contracts/index';
import {
  fromEffectiveModelConfig,
  parseModelConfigurationId,
  type ModelConfiguration,
  type ModelTransportRequest,
} from '../foundation/model/index';
import { AgentRuntimeError } from '../errors/agent-errors';

/**
 * What the runtime needs to ask the applied catalog about a connection: the registry it consults
 * for catalog entries, and where a credential ultimately comes from.
 */
export interface ModelAccessSource {
  registry(): {
    effective(
      providerId: string,
      modelId: string,
    ): Parameters<typeof fromEffectiveModelConfig>[0] | undefined;
    resolve(model: {
      providerId: string;
      modelId: string;
    }): { baseUrl?: string; headers?: Record<string, string> } | undefined;
  };
  apiKey(providerId: string): Promise<string | undefined>;
}

/**
 * Which user-owned model connections exist, and whether each is usable.
 *
 * Configuration authority stays in `model-library`; this only holds the applied result for the
 * current process, which is why it is a small object rather than three fields on the runtime. The
 * registry itself (`ModelRegistry`), session model binding, refresh and recovery triggers remain
 * `AgentRuntime`'s: they are execution, not configuration.
 *
 * A provider is *known* once the catalog listed it, and *configured* only when it is enabled and
 * carries a key. The distinction matters: unknown-provider chats fall back to legacy environment
 * pickups, while a known-but-unconfigured provider must not be silently used.
 */
export class ModelAccess {
  constructor(private readonly source: ModelAccessSource) {}

  private readonly known = new Set<string>();
  private readonly configured = new Set<string>();
  private readonly configs = new Map<string, AgentProviderConfig>();

  get knownIds(): ReadonlySet<string> {
    return this.known;
  }
  get knownCount(): number {
    return this.known.size;
  }
  /** No user connection at all: the only state in which legacy environment providers apply. */
  get isEmpty(): boolean {
    return this.known.size === 0;
  }

  isKnown(providerId: string): boolean {
    return this.known.has(providerId);
  }
  isConfigured(providerId: string): boolean {
    return this.configured.has(providerId);
  }
  provider(providerId: string): AgentProviderConfig | undefined {
    return this.configs.get(providerId);
  }

  /** Replace the applied catalog. Callers own the registry side effects and the refresh. */
  replace(providers: readonly AgentProviderConfig[]): void {
    this.known.clear();
    this.configured.clear();
    this.configs.clear();
    for (const provider of providers) {
      this.known.add(provider.id);
      this.configs.set(provider.id, provider);
      if (provider.enabled && provider.apiKey) this.configured.add(provider.id);
    }
  }

  /** Providers the previous catalog had and the next one dropped. */
  removed(providers: readonly AgentProviderConfig[]): string[] {
    const next = new Set(providers.map((provider) => provider.id));
    return [...this.known].filter((providerId) => !next.has(providerId));
  }

  /** The configuration a transport request refers to, if this catalog can describe it. */
  configuration(request: { providerId: string; modelId: string }): ModelConfiguration | undefined {
    const entry = this.source.registry().effective(request.providerId, request.modelId);
    if (entry) return fromEffectiveModelConfig(entry);
    const provider = this.provider(request.providerId);
    if (provider) {
      return {
        providerId: request.providerId,
        modelId: request.modelId,
        protocol: provider.apiFormat,
        maxOutputTokens: null,
      };
    }
    if (request.providerId === 'openrouter') {
      return {
        providerId: request.providerId,
        modelId: request.modelId,
        protocol: 'openai-completions',
        maxOutputTokens: null,
      };
    }
    return undefined;
  }

  /** Resolve the endpoint and credential for one model transport request. */
  async endpoint(
    request: ModelTransportRequest,
  ): Promise<{ url: string; headers?: Record<string, string> }> {
    const parsed = parseModelConfigurationId(request.modelConfigurationId);
    const provider = this.provider(parsed.providerId);
    const model = this.source
      .registry()
      .resolve({ providerId: parsed.providerId, modelId: parsed.modelId });
    const baseUrl =
      provider?.baseUrl ??
      model?.baseUrl ??
      (parsed.providerId === 'openrouter' ? 'https://openrouter.ai/api/v1' : undefined);
    if (!baseUrl)
      throw new AgentRuntimeError(
        'AUTH_ERROR',
        `No endpoint configured for provider "${parsed.providerId}"`,
      );
    const apiKey =
      typeof provider?.apiKey === 'string' && provider.apiKey.length > 0
        ? provider.apiKey
        : await this.source.apiKey(parsed.providerId);
    if (!apiKey)
      throw new AgentRuntimeError(
        'AUTH_ERROR',
        `No API key configured for provider "${parsed.providerId}"`,
      );
    const path =
      request.protocol === 'openai-responses'
        ? '/responses'
        : request.protocol === 'anthropic-messages'
          ? '/messages'
          : '/chat/completions';
    return {
      url: baseUrl.replace(/\/+$/, '') + path,
      headers: {
        ...(model?.headers ?? {}),
        ...(request.protocol === 'anthropic-messages'
          ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
          : { authorization: `Bearer ${apiKey}` }),
      },
    };
  }
}
