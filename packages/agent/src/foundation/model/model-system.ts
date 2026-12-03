import type {
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
  ToolCall,
} from '../contracts/model-protocol';
import type { MiaoUsage } from '../contracts/agent/usage';
import type { ExecutionJson } from '../contracts/execution/values';
import { createIdSource, type IdSource } from '../host/ids';
import type { Clock } from '../host/clock';
import {
  CanonicalModelRequestBodySchema,
  encodeCanonicalCompletion,
  encodeCanonicalRequestBody,
  type CanonicalModelCompletion,
  type CanonicalStreamChunk,
  type CanonicalStreamChunkBody,
  type ModelProtocol,
} from './canonical';
import type { ModelConfiguration, ModelConfigurationSource } from './configuration';
import { ModelCallError } from './errors';
import { ModelCallJournal, type ModelCallScope } from './journal';
import { resolveRetryPolicy, type ModelRetryPolicy } from './retry';
import { normalizeUsage } from './usage';
import { modelConfigurationId, type ModelTransportPort } from './transport';
import {
  canonicalContext,
  canonicalCompletion,
  canonicalUsage,
  assertNativeRoute,
} from './canonical-native';

export interface ModelStreamRequest {
  providerId: string;
  modelId: string;
  protocol?: ModelProtocol;
  body: import('./canonical').CanonicalModelRequestBody;
  scope?: ModelCallScope;
  retry?: Partial<ModelRetryPolicy>;
  transport?: ModelTransportPort;
}
export interface ModelStreamOptions {
  onChunk?: (chunk: CanonicalStreamChunk) => void | Promise<void>;
  signal?: AbortSignal;
}
export interface ModelStreamResult {
  completion: CanonicalModelCompletion;
  usage: MiaoUsage;
  providerId: string;
  modelId: string;
  protocol: ModelProtocol;
  requestId: string;
  attempts: number;
  chunks: number;
}
/** The sole registered native provider collection, with credentials bound by the trusted host. */
export interface NativeModelPort {
  resolve(route: {
    providerId: string;
    modelId: string;
    protocol: ModelProtocol;
  }): Model | undefined | Promise<Model | undefined>;
  stream(
    model: Model,
    context: Context,
    options: SimpleStreamOptions,
  ): AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
  /** Actual authorized transport; wrappers may observe it but cannot resolve credentials. */
  fetch?: typeof fetch;
}
export interface ModelSystemOptions {
  native: NativeModelPort;
  config: ModelConfigurationSource;
  transport?: ModelTransportPort;
  journal?: ModelCallJournal;
  retry?: Partial<ModelRetryPolicy>;
  clock?: Clock;
  ids?: IdSource;
}
/** Canonical client façade. Provider request construction, decoding and retry remain native. */
export class ModelSystem {
  private readonly ids: IdSource;
  constructor(private readonly options: ModelSystemOptions) {
    this.ids = options.ids ?? createIdSource();
  }
  async configuration(request: {
    providerId: string;
    modelId: string;
  }): Promise<ModelConfiguration> {
    const result = await this.options.config.resolve(request);
    if (!result)
      throw new ModelCallError(
        'MODEL_NOT_CONFIGURED',
        `No configuration for ${request.providerId}/${request.modelId}`,
      );
    return result;
  }
  async stream(
    request: ModelStreamRequest,
    options: ModelStreamOptions = {},
  ): Promise<ModelStreamResult> {
    const parsed = CanonicalModelRequestBodySchema.safeParse(request.body);
    if (!parsed.success) throw new ModelCallError('MODEL_REQUEST_INVALID', parsed.error.message);
    const configuration = await this.configuration(request),
      protocol = request.protocol ?? configuration.protocol;
    const route = { providerId: request.providerId, modelId: request.modelId, protocol };
    if (configuration.providerId !== route.providerId || configuration.modelId !== route.modelId)
      throw new ModelCallError(
        'MODEL_NOT_CONFIGURED',
        'The model configuration changed the requested route.',
      );
    const model = await this.options.native.resolve(route);
    if (!model)
      throw new ModelCallError(
        'MODEL_NOT_CONFIGURED',
        'The selected native provider/model is not registered.',
      );
    assertNativeRoute(model, route);
    const context = canonicalContext(parsed.data, model),
      controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    signal.throwIfAborted();
    const settings = parsed.data.settings;
    const policy = resolveRetryPolicy({ ...this.options.retry, ...request.retry });
    const callId = this.ids.next('model-call'),
      journal = this.options.journal;
    const entry =
      journal && request.scope
        ? journal.begin({
            scope: request.scope,
            route,
            request: encodeCanonicalRequestBody(parsed.data),
          })
        : undefined;
    let sequence = 0,
      chunks = 0,
      attempts = 0;
    const emit = async (chunk: CanonicalStreamChunkBody) => {
      chunks++;
      await options.onChunk?.({ ...chunk, sequence: sequence++ } as CanonicalStreamChunk);
    };
    const transport = request.transport ?? this.options.transport;
    const baseFetch = transport
      ? nativeTransportFetch(
          transport,
          {
            callId,
            protocol,
            modelConfigurationId: modelConfigurationId(route.providerId, route.modelId),
          },
          signal,
        )
      : this.options.native.fetch;
    const observedFetch =
      baseFetch && entry ? journal!.instrumentFetch(baseFetch, entry) : baseFetch;
    const instrumented = observedFetch
      ? (((...args: Parameters<typeof fetch>) => {
          attempts++;
          if (entry && typeof args[1]?.body === 'string')
            journal!.appendHttpBody(entry, args[1].body);
          return observedFetch(...args);
        }) as typeof fetch)
      : undefined;
    const started = new Set<string>();
    let running: AssistantMessageEventStream | undefined;
    try {
      const knownOutput =
        settings?.maxOutputTokens ?? configuration.maxOutputTokens ?? model.maxTokens;
      const native = (running = await this.options.native.stream(model, context, {
        signal,
        ...(instrumented ? { fetch: instrumented } : {}),
        maxRetries: policy.maxRetries,
        maxRetryDelayMs: policy.maxRetryDelayMs,
        ...(knownOutput
          ? {
              maxTokens: Math.min(knownOutput, model.maxTokens > 0 ? model.maxTokens : knownOutput),
            }
          : {}),
        ...(settings?.temperature !== undefined ? { temperature: settings.temperature } : {}),
        reasoning:
          settings?.reasoning?.mode === 'effort'
            ? settings.reasoning.effort
            : settings?.reasoning?.mode === 'off'
              ? 'off'
              : undefined,
        onPayload: (payload) => {
          if (entry && !baseFetch)
            journal!.appendWirePayload(entry, JSON.parse(JSON.stringify(payload)) as ExecutionJson);
        },
      }));
      for await (const event of native) {
        if (event.type === 'text_delta') await emit({ type: 'text-delta', text: event.delta });
        else if (event.type === 'thinking_delta')
          await emit({ type: 'reasoning-delta', text: event.delta });
        else if (
          event.type === 'toolcall_start' ||
          event.type === 'toolcall_delta' ||
          event.type === 'toolcall_end'
        ) {
          const call =
            event.type === 'toolcall_end'
              ? event.toolCall
              : (event.partial.content[event.contentIndex] as ToolCall);
          if (!call || call.type !== 'toolCall' || !call.id || !call.name)
            throw new ModelCallError(
              'MODEL_CALL_FAILED',
              'The native provider emitted an unbound tool call.',
            );
          if (!started.has(call.id)) {
            started.add(call.id);
            await emit({ type: 'tool-call-start', id: call.id, name: call.name });
          }
          if (event.type === 'toolcall_delta')
            await emit({ type: 'tool-call-arguments', id: call.id, delta: event.delta });
          else if (event.type === 'toolcall_end')
            await emit({ type: 'tool-call-end', id: call.id });
        }
      }
      const message = await native.result(),
        completion = canonicalCompletion(message);
      const usage = normalizeUsage({
        inputTokens: message.usage.input,
        inputIncludesCache: false,
        outputTokens: message.usage.output,
        cacheReadTokens: message.usage.cacheRead,
        cacheWriteTokens: message.usage.cacheWrite,
        reasoningTokens: message.usage.reasoning,
        totalTokens: message.usage.totalTokens,
        cost: message.usage.cost,
      });
      await emit({ type: 'usage', usage: canonicalUsage(message.usage) });
      await emit({ type: 'finish', reason: completion.stopReason });
      const failed = message.stopReason === 'error' || message.stopReason === 'aborted';
      if (entry)
        journal!.complete(entry, {
          status: message.stopReason === 'aborted' ? 'cancelled' : failed ? 'failed' : 'succeeded',
          usage,
          ...(failed
            ? { errorCode: message.stopReason === 'aborted' ? 'ABORTED' : 'PROVIDER_ERROR' }
            : {}),
          response: encodeCanonicalCompletion(completion),
          ...(message.responseId ? { providerRequestIds: [message.responseId] } : {}),
        });
      if (failed) {
        const failure = new ModelCallError(
          message.stopReason === 'aborted' ? 'MODEL_CALL_ABORTED' : 'MODEL_CALL_FAILED',
          message.errorMessage ?? 'Native model call failed.',
        ) as ModelCallError & { completion: CanonicalModelCompletion };
        failure.completion = completion;
        throw failure;
      }
      return {
        completion,
        usage,
        ...route,
        requestId: entry?.record.requestId ?? callId,
        attempts: attempts || entry?.record.attempts || 1,
        chunks,
      };
    } catch (error) {
      controller.abort(error);
      if (running) await running.result().catch(() => undefined);
      if (entry?.record.status === 'started')
        journal!.complete(entry, {
          status: signal.aborted ? 'cancelled' : 'failed',
          errorCode: signal.aborted ? 'ABORTED' : 'MODEL_CALL_FAILED',
        });
      throw error;
    }
  }
}

/** An optional wire transport carries native frames; native providers still own the protocol. */
function nativeTransportFetch(
  transport: ModelTransportPort,
  route: { callId: string; protocol: ModelProtocol; modelConfigurationId: string },
  outer: AbortSignal,
): typeof fetch {
  return (async (_input: unknown, init?: RequestInit) => {
    const stop = new AbortController(),
      signal = AbortSignal.any([outer, stop.signal, ...(init?.signal ? [init.signal] : [])]);
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>, resume: (() => void) | undefined;
    let ready!: () => void,
      rejectReady!: (error: unknown) => void,
      seen = false;
    const first = new Promise<void>((resolve, reject) => {
      ready = resolve;
      rejectReady = reject;
    });
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
      pull() {
        resume?.();
        resume = undefined;
      },
      cancel() {
        stop.abort();
        resume?.();
      },
    });
    const frame = async (value: ExecutionJson) => {
      signal.throwIfAborted();
      seen = true;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
      ready();
      if ((controller.desiredSize ?? 1) <= 0)
        await new Promise<void>((resolve) => {
          const done = () => {
            signal.removeEventListener('abort', done);
            resolve();
          };
          resume = done;
          signal.addEventListener('abort', done, { once: true });
          if (signal.aborted) done();
        });
      signal.throwIfAborted();
    };
    void transport
      .request(
        { ...route, payload: JSON.parse(String(init?.body)) as ExecutionJson },
        signal,
        frame,
      )
      .then(async (terminal) => {
        if (!seen) await frame(terminal);
        controller.close();
        ready();
      })
      .catch((error) => {
        rejectReady(error);
        try {
          controller.error(error);
        } catch {
          /* Reader already cancelled. */
        }
      });
    try {
      await first;
    } catch (error) {
      const failure = error as {
        status?: number;
        retryAfterMs?: number;
        retryable?: boolean;
        message?: string;
      };
      const status = failure.status ?? (failure.retryable === false ? 400 : undefined);
      if (
        status !== undefined &&
        Number.isInteger(status) &&
        status >= 400 &&
        status <= 599 &&
        !signal.aborted
      )
        return new Response(
          JSON.stringify({
            error: {
              message: failure.message ?? 'The authorized model transport rejected the request.',
            },
          }),
          {
            status,
            headers: {
              'content-type': 'application/json',
              ...(failure.retryAfterMs !== undefined
                ? { 'retry-after-ms': String(failure.retryAfterMs) }
                : {}),
            },
          },
        );
      throw error;
    }
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
}
