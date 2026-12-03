import { createAssistantMessageEventStream } from './event-stream';
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  DeferredCancelOptions,
  DeferredFetchOptions,
  DeferredHandle,
  Model,
  ProviderHeaders,
  ProviderStreams,
  SimpleStreamOptions,
  Usage,
} from './types';

export interface Credential {
  type?: string;
  key?: string;
  [key: string]: unknown;
}
export interface AuthResult {
  auth: { apiKey?: string; headers?: ProviderHeaders };
  source?: string;
}
export interface AuthResolutionContext {
  signal: AbortSignal;
  credential?: Credential;
  env?: Record<string, string>;
}
export interface ProviderAuth {
  apiKey?: {
    name: string;
    resolve(
      context: AuthResolutionContext,
    ): AuthResult | undefined | Promise<AuthResult | undefined>;
  };
}
export interface Provider<TApi extends Api = Api> {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly headers?: ProviderHeaders;
  readonly auth: ProviderAuth;
  getModels(): readonly Model<TApi>[];
  stream(
    model: Model<TApi>,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
  streamSimple(
    model: Model<TApi>,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
  fetchDeferred?(
    model: Model<TApi>,
    handle: DeferredHandle,
    options?: DeferredFetchOptions,
  ): AssistantMessageEventStream;
  cancelDeferred?(
    model: Model<TApi>,
    handle: DeferredHandle,
    options?: DeferredCancelOptions,
  ): Promise<void>;
}
export interface CreateProviderOptions<TApi extends Api = Api> {
  id: string;
  name?: string;
  baseUrl?: string;
  headers?: ProviderHeaders;
  auth: ProviderAuth;
  models: readonly Model<TApi>[];
  api: ProviderStreams | Partial<Record<TApi, ProviderStreams>>;
}
export interface Models {
  getProviders(): readonly Provider[];
  getProvider(id: string): Provider | undefined;
  getModels(providerId?: string): readonly Model[];
  getModel(providerId: string, modelId: string): Model | undefined;
  getAuth(
    provider: string | Model,
    overrides?: { apiKey?: string; signal?: AbortSignal; env?: Record<string, string> },
  ): Promise<AuthResult | undefined>;
  getAvailable(providerId?: string, options?: { signal?: AbortSignal }): Promise<readonly Model[]>;
  stream(
    model: Model,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
  streamSimple(
    model: Model,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
  complete(
    model: Model,
    context: Context,
    options?: SimpleStreamOptions,
  ): Promise<AssistantMessage>;
  completeSimple(
    model: Model,
    context: Context,
    options?: SimpleStreamOptions,
  ): Promise<AssistantMessage>;
  streamDeferred(
    model: Model,
    handle: DeferredHandle,
    options?: DeferredFetchOptions,
  ): AssistantMessageEventStream;
  fetchDeferred(
    model: Model,
    handle: DeferredHandle,
    options?: DeferredFetchOptions,
  ): Promise<AssistantMessage>;
  cancelDeferred(
    model: Model,
    handle: DeferredHandle,
    options?: DeferredCancelOptions,
  ): Promise<void>;
}
export interface MutableModels extends Models {
  setProvider(provider: Provider): void;
  deleteProvider(id: string): void;
  clearProviders(): void;
}
export interface CreateModelsOptions {
  credentials?: {
    get(providerId: string): Credential | undefined | Promise<Credential | undefined>;
  };
}

export function emptyModelUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
function failure(model: Model, error: unknown, signal?: AbortSignal): AssistantMessage {
  return {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    usage: emptyModelUsage(),
    timestamp: Date.now(),
    stopReason: signal?.aborted ? 'aborted' : 'error',
    errorMessage: error instanceof Error ? error.message : String(error),
  };
}
function failedStream(
  model: Model,
  error: unknown,
  signal?: AbortSignal,
): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  const message = failure(model, error, signal);
  output.push({
    type: 'error',
    reason: message.stopReason === 'aborted' ? 'aborted' : 'error',
    error: message,
  });
  return output;
}

/** Construct a provider from explicit protocol adapters; no global provider registry exists. */
export function createProvider<TApi extends Api = Api>(
  input: CreateProviderOptions<TApi>,
): Provider<TApi> {
  if (!input.id) throw new Error('MODEL_PROVIDER_ID_REQUIRED');
  const streams = (model: Model<TApi>): ProviderStreams | undefined => {
    const api = input.api;
    return 'streamSimple' in api && typeof api.streamSimple === 'function'
      ? (api as ProviderStreams)
      : (api as Partial<Record<TApi, ProviderStreams>>)[model.api];
  };
  const invoke = (
    method: 'stream' | 'streamSimple',
    model: Model<TApi>,
    context: Context,
    options?: SimpleStreamOptions,
  ) => {
    const implementation = streams(model);
    if (!implementation)
      return failedStream(
        model,
        new Error(`MODEL_PROTOCOL_UNAVAILABLE: ${model.api}`),
        options?.signal,
      );
    return implementation[method](model, context, options);
  };
  return {
    id: input.id,
    name: input.name ?? input.id,
    baseUrl: input.baseUrl,
    headers: input.headers,
    auth: input.auth,
    getModels: () => [...input.models],
    stream: (model, context, options) => invoke('stream', model, context, options),
    streamSimple: (model, context, options) => invoke('streamSimple', model, context, options),
    fetchDeferred: (model, handle, options) => {
      const implementation = streams(model);
      return implementation?.fetchDeferred
        ? implementation.fetchDeferred(model, handle, options)
        : failedStream(model, new Error('MODEL_DEFERRED_UNAVAILABLE'), options?.signal);
    },
    cancelDeferred: async (model, handle, options) => {
      const implementation = streams(model);
      if (!implementation?.cancelDeferred) throw new Error('MODEL_DEFERRED_UNAVAILABLE');
      await implementation.cancelDeferred(model, handle, options);
    },
  };
}

/** Per-instance catalog and credential resolution; the Host remains credential storage authority. */
export function createModels(options: CreateModelsOptions = {}): MutableModels {
  const providers = new Map<string, Provider>();
  const getAuth: Models['getAuth'] = async (identity, overrides = {}) => {
    const id = typeof identity === 'string' ? identity : identity.provider;
    const provider = providers.get(id);
    if (!provider) return undefined;
    const signal = overrides.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    if (overrides.apiKey !== undefined)
      return { auth: { apiKey: overrides.apiKey }, source: 'Host request' };
    const credential = await options.credentials?.get(id);
    signal.throwIfAborted();
    const resolved = await provider.auth.apiKey?.resolve({
      signal,
      credential,
      env: overrides.env,
    });
    signal.throwIfAborted();
    return resolved;
  };
  const getModels = (providerId?: string): Model[] => {
    const selected =
      providerId === undefined
        ? [...providers.values()]
        : [providers.get(providerId)].filter((provider): provider is Provider => Boolean(provider));
    return selected.flatMap((provider) => {
      try {
        return [...provider.getModels()];
      } catch (cause) {
        throw new Error(`MODEL_CATALOG_UNAVAILABLE: ${provider.id}`, { cause });
      }
    });
  };
  const request = (
    mode: 'stream' | 'streamSimple' | 'fetchDeferred',
    model: Model,
    context: Context | DeferredHandle,
    settings: SimpleStreamOptions = {},
  ) => {
    const controller = new AbortController();
    settings = {
      ...settings,
      signal: settings.signal
        ? AbortSignal.any([settings.signal, controller.signal])
        : controller.signal,
    };
    const output = createAssistantMessageEventStream((reason) => controller.abort(reason));
    void (async () => {
      try {
        settings.signal?.throwIfAborted();
        const provider = providers.get(model.provider);
        if (!provider) throw new Error(`MODEL_PROVIDER_UNAVAILABLE: ${model.provider}`);
        const resolved = await getAuth(model, settings);
        if (!resolved) throw new Error(`MODEL_AUTH_UNAVAILABLE: ${model.provider}`);
        const headers = {
          ...provider.headers,
          ...resolved.auth.headers,
          ...model.headers,
          ...settings.headers,
        };
        const transformed = settings.transformHeaders
          ? await settings.transformHeaders(headers)
          : headers;
        const effective: SimpleStreamOptions = {
          ...settings,
          apiKey: resolved.auth.apiKey ?? settings.apiKey,
          headers: transformed,
        };
        settings.signal?.throwIfAborted();
        const source =
          mode === 'fetchDeferred'
            ? provider.fetchDeferred?.(model, context as DeferredHandle, effective)
            : provider[mode](model, context as Context, effective);
        if (!source) throw new Error('MODEL_DEFERRED_UNAVAILABLE');
        for await (const event of source) output.push(event);
        output.end(await source.result());
      } catch (error) {
        const message = failure(model, error, settings.signal);
        output.push({
          type: 'error',
          reason: message.stopReason === 'aborted' ? 'aborted' : 'error',
          error: message,
        });
      }
    })();
    return output;
  };
  return {
    getProviders: () => [...providers.values()],
    getProvider: (id) => providers.get(id),
    getModels,
    getModel: (provider, id) => getModels(provider).find((model) => model.id === id),
    getAuth,
    getAvailable: async (providerId, settings = {}) => {
      const candidates =
        providerId === undefined
          ? [...providers.values()]
          : [providers.get(providerId)].filter((value): value is Provider => Boolean(value));
      const available: Model[] = [];
      for (const provider of candidates)
        if (await getAuth(provider.id, settings)) available.push(...getModels(provider.id));
      return available;
    },
    setProvider: (provider) => {
      if (!provider.id) throw new Error('MODEL_PROVIDER_ID_REQUIRED');
      providers.set(provider.id, provider);
    },
    deleteProvider: (id) => {
      providers.delete(id);
    },
    clearProviders: () => providers.clear(),
    stream: (model, context, settings) => request('stream', model, context, settings),
    streamSimple: (model, context, settings) => request('streamSimple', model, context, settings),
    complete: (model, context, settings) => request('stream', model, context, settings).result(),
    completeSimple: (model, context, settings) =>
      request('streamSimple', model, context, settings).result(),
    streamDeferred: (model, handle, settings) => request('fetchDeferred', model, handle, settings),
    fetchDeferred: (model, handle, settings) =>
      request('fetchDeferred', model, handle, settings).result(),
    cancelDeferred: async (model, handle, settings = {}) => {
      settings.signal?.throwIfAborted();
      const provider = providers.get(model.provider);
      if (!provider?.cancelDeferred) throw new Error('MODEL_DEFERRED_UNAVAILABLE');
      const auth = await getAuth(model, settings);
      if (!auth) throw new Error(`MODEL_AUTH_UNAVAILABLE: ${model.provider}`);
      await provider.cancelDeferred(model, handle, {
        ...settings,
        apiKey: auth.auth.apiKey ?? settings.apiKey,
        headers: {
          ...provider.headers,
          ...auth.auth.headers,
          ...model.headers,
          ...settings.headers,
        },
      });
    },
  };
}
export function calculateCost(model: Model, usage: Usage): Usage['cost'] {
  const rates =
    [...(model.cost.tiers ?? [])]
      .filter((tier) => usage.input + usage.cacheRead + usage.cacheWrite >= tier.minInputTokens)
      .sort((a, b) => b.minInputTokens - a.minInputTokens)[0] ?? model.cost;
  const input = (usage.input * rates.input) / 1_000_000,
    output = (usage.output * rates.output) / 1_000_000;
  const writeTotal = Math.max(0, usage.cacheWrite);
  const longWrite = Math.min(
    writeTotal,
    Math.max(0, Number.isFinite(usage.cacheWrite1h) ? usage.cacheWrite1h! : 0),
  );
  // cacheWrite1h is part of cacheWrite. Host-provided rates remain authoritative;
  // only Anthropic's 1h/5min ratio applies when a known 5min rate is available.
  const longRate =
    rates.cacheWrite1h ??
    (model.api === 'anthropic-messages' && rates.cacheWrite > 0
      ? rates.cacheWrite * 1.6
      : rates.cacheWrite);
  const cacheRead = (usage.cacheRead * rates.cacheRead) / 1_000_000;
  const cacheWrite =
    ((writeTotal - longWrite) * rates.cacheWrite + longWrite * longRate) / 1_000_000;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}
export function hasApi<TApi extends Api>(model: Model, api: TApi): model is Model<TApi> {
  return model.api === api;
}
export function modelsAreEqual(left?: Model | null, right?: Model | null): boolean {
  return Boolean(left && right && left.id === right.id && left.provider === right.provider);
}
