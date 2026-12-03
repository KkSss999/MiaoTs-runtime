import { fauxProvider } from '../model/native/index';
import { EnvAuthProvider, type AgentAuthProvider } from '../model/auth-provider';
import { ModelRegistry } from '../model/model-registry';
import { MiaoModelCallJournal, type ModelCallSink } from '../model/model-call-journal';
import { ProviderRegistry } from '../model/provider-registry';
import { createMiaoUserProvider } from '../model/user-provider';
import { ModelSystem } from '../foundation/model/index';
import type { AgentProviderConfig, EffectiveModelConfig } from '../foundation/contracts/index';
import { ModelAccess } from './model-access';

/**
 * Assemble the model stack the runtime runs on: credentials, the call journal, the provider
 * registry, the registry of effective models, and the transport hooks the model system calls
 * back into.
 *
 * This is application assembly, not runtime behaviour. D2 keeps configuration authority in
 * `model-library` and protocol/vendor adaptation in `model-system`; the runtime only decides *when*
 * a model is called. Keeping the wiring in one function stops the constructor from hiding twenty-odd
 * statements between unrelated runtime setup and states the order that matters — credentials, then
 * journal, then transport, then registry — once, top to bottom.
 */
export interface ModelStackInput {
  env: NodeJS.ProcessEnv;
  now(): number;
  fetch?: typeof globalThis.fetch;
  retry?: Partial<import('../foundation/model/index').ModelRetryPolicy>;
  /** Effective model entries, exactly what `ProviderRegistry.buildModels` accepts. */
  modelCatalog?: readonly EffectiveModelConfig[];
  faux: boolean;
  fauxOptions?: Parameters<typeof fauxProvider>[0];
  sink?: ModelCallSink;
  authProvider?: AgentAuthProvider;
  /** Task/execution identity for a call, so the journal can attribute it. */
  enrich(scope: { sessionId: string; runId?: string }): Record<string, unknown>;
  emit(record: Record<string, unknown>): void;
}

export interface ModelStack {
  auth: AgentAuthProvider;
  providers: ProviderRegistry;
  models: ModelRegistry;
  modelAccess: ModelAccess;
  modelCalls: MiaoModelCallJournal;
  modelSystem: ModelSystem;
  fauxHandle?: { provider: unknown };
  applyModelCatalog(entries: readonly EffectiveModelConfig[]): void;
  applyProviderCatalog(
    providers: readonly AgentProviderConfig[],
    entries: readonly EffectiveModelConfig[],
  ): void;
  onProvidersChanged(listener: () => void): () => void;
}

export function createModelStack(input: ModelStackInput): ModelStack {
  const auth = input.authProvider ?? new EnvAuthProvider(input.env);
  const modelCalls = new MiaoModelCallJournal({
    sink: input.sink,
    now: input.now,
    enrich: (scope) => input.enrich(scope),
    emit: (record) => input.emit(record as unknown as Record<string, unknown>),
  });

  const providers = new ProviderRegistry();
  let fauxHandle: ReturnType<typeof fauxProvider> | undefined;
  if (input.env.MIAO_AGENT_LEGACY_ENV !== '0') providers.registerBuiltins();
  if (input.faux) {
    const slowTokens = input.env.MIAO_AGENT_FAUX_TOKENS_PER_SECOND
      ? Number(input.env.MIAO_AGENT_FAUX_TOKENS_PER_SECOND)
      : undefined;
    fauxHandle = fauxProvider(
      input.fauxOptions ??
        (slowTokens ? { tokensPerSecond: slowTokens, tokenSize: { min: 1, max: 1 } } : undefined),
    );
    providers.register('faux', () => fauxHandle!.provider);
  }

  const models = new ModelRegistry(providers.buildModels(input.modelCatalog), auth, {
    allowUncataloguedModels: input.env.MIAO_AGENT_LEGACY_ENV !== '0',
  });
  if (input.modelCatalog && input.modelCatalog.length > 0) models.setCatalog(input.modelCatalog);

  // The endpoint and configuration lookups read the applied catalog through this registry, so the
  // access object is created against the registry rather than against the runtime.
  const modelAccess = new ModelAccess({
    registry: () => ({
      effective: (providerId, modelId) =>
        models.effective(providerId, modelId) as EffectiveModelConfig | undefined,
      resolve: (model) =>
        models.resolve(model) as { baseUrl?: string; headers?: Record<string, string> } | undefined,
    }),
    apiKey: async (providerId) => (await auth.getApiKey(providerId)) ?? undefined,
  });

  const modelSystem = new ModelSystem({
    native: {
      resolve: (request) =>
        models.resolve({ providerId: request.providerId, modelId: request.modelId }),
      stream: async (model, context, options) =>
        models.collection.streamSimple(model, context, {
          ...options,
          apiKey: options?.apiKey ?? (await auth.getApiKey(model.provider)),
          ...(input.fetch ? { fetch: input.fetch } : {}),
        }),
    },
    config: { resolve: (request) => modelAccess.configuration(request) },
    journal: modelCalls.journal,
    clock: { now: input.now },
    ...(input.retry ? { retry: input.retry } : {}),
  });
  const providerChanges = new Set<() => void>();

  return {
    auth,
    providers,
    models,
    modelAccess,
    modelCalls,
    modelSystem,
    fauxHandle,
    onProvidersChanged(listener) {
      providerChanges.add(listener);
      return () => {
        providerChanges.delete(listener);
      };
    },
    applyModelCatalog(entries) {
      providers.applyCatalog(models.collection, entries);
      models.setCatalog(entries);
    },
    applyProviderCatalog(connections, entries) {
      for (const providerId of modelAccess.removed(connections)) {
        models.collection.deleteProvider(providerId);
      }
      for (const connection of connections) {
        if (!connection.enabled) {
          models.collection.deleteProvider(connection.id);
          continue;
        }
        models.collection.setProvider(
          createMiaoUserProvider(
            connection,
            entries.filter((entry) => entry.providerId === connection.id),
          ),
        );
      }
      modelAccess.replace(connections);
      models.setCatalog(entries);
      for (const listener of providerChanges) listener();
    },
  };
}
