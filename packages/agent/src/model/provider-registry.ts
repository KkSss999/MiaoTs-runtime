import { createModels, type MutableModels, type Provider } from './native';
import { type EffectiveModelConfig } from '../foundation/contracts/models/index';
import { mergeProviderCatalog } from './provider-catalog';

// Native provider factories share only HTTP/SSE infrastructure; no vendor SDK is loaded.
import {
  anthropicProvider,
  moonshotaiProvider,
  openaiProvider,
  openrouterProvider,
} from './native/providers';

export type ProviderFactory = () => Provider;

/**
 * Registry of the provider implementations Miao is allowed to use.
 *
 * Adding a provider is an explicit registration — there is no `providers/all`
 * import that would drag every SDK into the runtime.
 */
export class ProviderRegistry {
  private readonly factories = new Map<string, ProviderFactory>();

  register(id: string, factory: ProviderFactory): void {
    this.factories.set(id, factory);
  }

  has(id: string): boolean {
    return this.factories.has(id);
  }

  list(): string[] {
    return [...this.factories.keys()];
  }

  /** The providers Miao ships with. */
  registerBuiltins(): void {
    this.register('anthropic', () => anthropicProvider());
    this.register('openai', () => openaiProvider());
    this.register('openrouter', () => openrouterProvider());
    this.register('moonshotai', () => moonshotaiProvider());
  }

  /** Build a fresh `Models` collection containing every registered provider. */
  buildModels(catalog?: readonly EffectiveModelConfig[]): MutableModels {
    const models = createModels();
    for (const factory of this.factories.values()) {
      models.setProvider(factory());
    }
    if (catalog && catalog.length > 0) {
      this.applyCatalog(models, catalog);
    }
    return models;
  }

  /**
   * Overlay the SQLite model library onto the code-registered providers.
   *
   * The provider's own adapter (`stream` / `streamSimple` / auth) is kept; only
   * the catalog is replaced.
   */
  applyCatalog(models: MutableModels, catalog: readonly EffectiveModelConfig[]): void {
    const byProvider = new Map<string, EffectiveModelConfig[]>();
    for (const entry of catalog) {
      const list = byProvider.get(entry.providerId) ?? [];
      list.push(entry);
      byProvider.set(entry.providerId, list);
    }

    for (const [providerId, entries] of byProvider) {
      const base = models.getProvider(providerId);
      if (!base) continue;
      models.setProvider(mergeProviderCatalog(base, entries));
    }
  }
}
