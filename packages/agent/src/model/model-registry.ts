import type { Api, Model, MutableModels } from './native/index';
import { type EffectiveModelConfig } from '../foundation/contracts/models/index';
import {
  type MiaoModelConfig,
  type MiaoModelInfo,
  type MiaoProviderInfo,
} from '../foundation/contracts/agent/model';
import type { AgentAuthProvider } from './auth-provider';

/**
 * Look-up layer over the native `Models` collection.
 *
 * Nothing in Miao references a concrete model id directly: everything resolves
 * through a `MiaoModelConfig { providerId, modelId }`.
 */
export class ModelRegistry {
  private catalog = new Map<string, EffectiveModelConfig>();
  private readonly allowUncataloguedModels: boolean;

  constructor(
    private readonly models: MutableModels,
    private readonly auth: AgentAuthProvider,
    options: { allowUncataloguedModels?: boolean } = {},
  ) {
    this.allowUncataloguedModels = options.allowUncataloguedModels ?? true;
  }

  private static key(providerId: string, modelId: string): string {
    return `${providerId}/${modelId}`;
  }

  /** Adopt the SQLite model library as the authoritative configuration. */
  setCatalog(entries: readonly EffectiveModelConfig[]): void {
    this.catalog = new Map(
      entries.map((entry) => [ModelRegistry.key(entry.providerId, entry.modelId), entry]),
    );
  }

  get catalogSize(): number {
    return this.catalog.size;
  }

  /** True once a model library has been applied. */
  get hasCatalog(): boolean {
    return this.catalog.size > 0;
  }

  /**
   * Models that Miao is allowed to run.
   *
   * Read from the library catalog, NOT from the provider's own listing. A provider exposes its full upstream catalog (OpenRouter advertises hundreds
   * of models), and picking a default from that list would silently select and
   * bill for a model the user never chose.
   */
  libraryModels(providerId?: string): EffectiveModelConfig[] {
    const entries = [...this.catalog.values()];
    return providerId ? entries.filter((entry) => entry.providerId === providerId) : entries;
  }

  /**
   * Whether a model may be used.
   *
   * While a library is loaded it is the allowlist: a model the library does not
   * know is rejected even if the provider would happily serve it. An empty
   * library (no catalog applied) leaves the provider catalog in charge, which
   * is what the smoke scripts and tests rely on.
   */
  isAllowed(config: { providerId: string; modelId: string }): boolean {
    if (this.allowUncataloguedModels && !this.hasCatalog) return true;
    return this.catalog.has(ModelRegistry.key(config.providerId, config.modelId));
  }

  /** Library configuration for a model (context window, max output, …). */
  effective(providerId: string, modelId: string): EffectiveModelConfig | undefined {
    return this.catalog.get(ModelRegistry.key(providerId, modelId));
  }

  /** Enriched listing: library values win over the provider's own numbers. */
  listModels(providerId?: string): MiaoModelInfo[] {
    const models = this.models
      .getModels(providerId)
      .filter((model) => this.isAllowed({ providerId: model.provider, modelId: model.id }));
    return models.map((model) => {
      const effective = this.effective(model.provider, model.id);
      return {
        providerId: model.provider,
        modelId: model.id,
        name: effective?.displayName ?? model.name,
        reasoning: effective?.reasoning ?? model.reasoning,
        contextWindow: effective?.contextWindow ?? model.contextWindow,
        // A library entry owns the number, including "no cap" (null).
        maxTokens: effective ? effective.maxOutputTokens : model.maxTokens,
        overridden: effective?.overridden,
        capabilities: effective?.capabilities,
      };
    });
  }

  get collection(): MutableModels {
    return this.models;
  }

  getProviderIds(): string[] {
    return this.models.getProviders().map((provider) => provider.id);
  }

  async providers(): Promise<MiaoProviderInfo[]> {
    const result: MiaoProviderInfo[] = [];
    const providers = this.models
      .getProviders()
      .filter(
        (provider) =>
          (this.allowUncataloguedModels && !this.hasCatalog) ||
          this.libraryModels(provider.id).length > 0,
      );
    for (const provider of providers) {
      const key = await this.auth.getApiKey(provider.id);
      result.push({ id: provider.id, name: provider.name, configured: Boolean(key) });
    }
    return result;
  }

  /** Resolve a Miao model config to a concrete Miao `Model`, or `undefined`. */
  resolve(config: MiaoModelConfig): Model<Api> | undefined {
    if (!this.models.getProvider(config.providerId)) return undefined;
    return this.models.getModel(config.providerId, config.modelId);
  }

  hasModel(config: MiaoModelConfig): boolean {
    return this.resolve(config) !== undefined;
  }
}
