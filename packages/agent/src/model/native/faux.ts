import { createHash, randomUUID } from 'node:crypto';
import { createAssistantMessageEventStream } from './event-stream';
import { calculateCost, createProvider, emptyModelUsage, type Provider } from './models';
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  DeferredHandle,
  Model,
  SimpleStreamOptions,
  TextContent,
  ThinkingContent,
  ToolCall,
  StreamFunction,
} from './types';

export interface FauxModelDefinition {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  cost?: Model['cost'];
  contextWindow?: number;
  maxTokens?: number;
}
export type FauxContentBlock = TextContent | ThinkingContent | ToolCall;
export interface FauxProviderState {
  callCount: number;
  deferredFetchCount: number;
  cancelledDeferred: DeferredHandle[];
}
export type FauxResponseFactory = (
  context: Context,
  options: SimpleStreamOptions | undefined,
  state: FauxProviderState,
  model: Model,
) => AssistantMessage | Promise<AssistantMessage>;
export type FauxResponseStep = AssistantMessage | FauxResponseFactory;
export interface RegisterFauxProviderOptions {
  api?: string;
  provider?: string;
  models?: FauxModelDefinition[];
  tokensPerSecond?: number;
  tokenSize?: { min?: number; max?: number };
  deferred?: { pendingFetches?: number; pollAfterMs?: number };
}
export interface FauxProviderHandle {
  provider: Provider;
  api: string;
  models: [Model, ...Model[]];
  state: FauxProviderState;
  getModel(): Model;
  getModel(id: string): Model | undefined;
  setResponses(responses: FauxResponseStep[]): void;
  appendResponses(responses: FauxResponseStep[]): void;
  getPendingResponseCount(): number;
}
export function fauxText(text: string): TextContent {
  return { type: 'text', text };
}
export function fauxThinking(thinking: string): ThinkingContent {
  return { type: 'thinking', thinking };
}
export function fauxToolCall(
  name: string,
  args: ToolCall['arguments'],
  options: { id?: string } = {},
): ToolCall {
  return { type: 'toolCall', id: options.id ?? `tool_${randomUUID()}`, name, arguments: args };
}
export function fauxAssistantMessage(
  content: string | FauxContentBlock | FauxContentBlock[],
  options: {
    stopReason?: AssistantMessage['stopReason'];
    errorMessage?: string;
    responseId?: string;
    deferred?: DeferredHandle;
    timestamp?: number;
  } = {},
): AssistantMessage {
  return {
    role: 'assistant',
    content:
      typeof content === 'string'
        ? [fauxText(content)]
        : Array.isArray(content)
          ? content
          : [content],
    api: 'faux',
    provider: 'faux',
    model: 'faux-1',
    usage: emptyModelUsage(),
    stopReason: options.stopReason ?? 'stop',
    timestamp: options.timestamp ?? Date.now(),
    ...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
    ...(options.responseId !== undefined ? { responseId: options.responseId } : {}),
    ...(options.deferred ? { deferred: options.deferred } : {}),
  };
}
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      reject(signal?.reason ?? new Error('MODEL_ABORTED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }, ms);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}
function promptText(context: Context): string {
  const messages = context.messages.map((message) => ({
    role: message.role,
    ...(message.role === 'toolResult'
      ? { toolName: message.toolName, toolCallId: message.toolCallId }
      : {}),
    content:
      typeof message.content === 'string'
        ? message.content
        : message.content.map((part) => {
            if (part.type !== 'image') return part;
            // An image is a modality, not base64 text tokens. Include its digest in
            // the fake cache identity while retaining the documented 1200-token estimate.
            return {
              type: 'image',
              mimeType: part.mimeType,
              digest: createHash('sha256').update(part.data).digest('hex'),
              estimate: ' '.repeat(4800),
            };
          }),
  }));
  return JSON.stringify({
    system: context.systemPrompt ?? '',
    messages,
    tools:
      context.tools?.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })) ?? [],
  });
}
function contentText(message: AssistantMessage): string {
  return message.content
    .map((part) =>
      part.type === 'text'
        ? part.text
        : part.type === 'thinking'
          ? part.thinking
          : `${part.name}:${JSON.stringify(part.arguments)}`,
    )
    .join('\n');
}

/** Deterministic local model for tests. Character estimates are explicitly synthetic usage. */
export function createFauxCore(options: RegisterFauxProviderOptions = {}) {
  const api = options.api ?? 'faux',
    provider = options.provider ?? 'faux';
  const definitions = options.models?.length ? options.models : [{ id: 'faux-1' }];
  const models = definitions.map((item): Model => ({
    id: item.id,
    name: item.name ?? item.id,
    api,
    provider,
    baseUrl: 'http://localhost:0',
    reasoning: item.reasoning ?? true,
    input: item.input ?? ['text', 'image'],
    contextWindow: item.contextWindow ?? 131_072,
    maxTokens: item.maxTokens ?? 8192,
    cost: item.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })) as [Model, ...Model[]];
  const state: FauxProviderState = { callCount: 0, deferredFetchCount: 0, cancelledDeferred: [] };
  let responses: FauxResponseStep[] = [];
  const prefixCache = new Map<string, string>();
  type Deferred = {
    handle: DeferredHandle;
    step: FauxResponseStep;
    context: Context;
    settings: SimpleStreamOptions;
    remaining: number;
    cancelled: boolean;
    result?: AssistantMessage;
  };
  const deferred = new Map<string, Deferred>();
  const chunkTokens = Math.max(
    1,
    Math.floor(options.tokenSize?.min ?? options.tokenSize?.max ?? 4),
  );
  const textWidth = chunkTokens * 4;
  const pace =
    options.tokensPerSecond !== undefined &&
    options.tokensPerSecond > 0 &&
    Number.isFinite(options.tokensPerSecond)
      ? 1000 / options.tokensPerSecond
      : 0;
  const usageFor = (
    message: AssistantMessage,
    context: Context,
    settings: SimpleStreamOptions,
    model: Model,
  ): AssistantMessage['usage'] => {
    if (message.usage.totalTokens > 0) return structuredClone(message.usage);
    const prompt = promptText(context),
      totalPrompt = Math.ceil(prompt.length / 4),
      output = Math.ceil(contentText(message).length / 4);
    let cacheRead = 0,
      cacheWrite = 0;
    if (settings.sessionId && settings.cacheRetention !== 'none') {
      const prior = prefixCache.get(settings.sessionId) ?? '';
      let chars = 0;
      while (chars < prior.length && chars < prompt.length && prior[chars] === prompt[chars])
        chars++;
      cacheRead = Math.min(totalPrompt, Math.floor(chars / 4));
      cacheWrite = totalPrompt - cacheRead;
      prefixCache.set(settings.sessionId, prompt);
    }
    const usage = {
      ...emptyModelUsage(),
      input: totalPrompt - cacheRead - cacheWrite,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: totalPrompt + output,
    };
    usage.cost = calculateCost(model, usage);
    return usage;
  };
  const render = (
    model: Model,
    context: Context,
    settings: SimpleStreamOptions,
    work: () => Promise<AssistantMessage>,
  ): AssistantMessageEventStream => {
    const controller = new AbortController();
    settings = {
      ...settings,
      signal: settings.signal
        ? AbortSignal.any([settings.signal, controller.signal])
        : controller.signal,
    };
    const output = createAssistantMessageEventStream((reason) => controller.abort(reason));
    const partial: AssistantMessage = {
      ...fauxAssistantMessage(''),
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: 'pending',
    };
    void (async () => {
      try {
        settings.signal?.throwIfAborted();
        await settings.onPayload?.(
          {
            model: model.id,
            messages: context.messages,
            tools: context.tools?.map((tool) => ({ name: tool.name, parameters: tool.parameters })),
            stream: true,
          },
          model,
        );
        await settings.onResponse?.({ status: 200, headers: {} }, model);
        const message = structuredClone(await work());
        message.api = model.api;
        message.provider = model.provider;
        message.model = model.id;
        settings.signal?.throwIfAborted();
        output.push({ type: 'start', partial });
        for (const block of message.content) {
          const index = partial.content.length;
          if (block.type === 'toolCall') {
            const call: ToolCall = { ...block, arguments: {} };
            partial.content.push(call);
            output.push({ type: 'toolcall_start', contentIndex: index, partial });
            const json = JSON.stringify(block.arguments);
            for (let at = 0; at < json.length; at += textWidth) {
              settings.signal?.throwIfAborted();
              const delta = json.slice(at, at + textWidth);
              if (pace)
                await delay(Math.max(1, Math.ceil((delta.length / 4) * pace)), settings.signal);
              output.push({ type: 'toolcall_delta', contentIndex: index, delta, partial });
            }
            call.arguments = block.arguments;
            output.push({ type: 'toolcall_end', contentIndex: index, toolCall: call, partial });
          } else {
            const text = block.type === 'text' ? block.text : block.thinking;
            const current =
              block.type === 'text' ? { ...block, text: '' } : { ...block, thinking: '' };
            partial.content.push(current);
            output.push({
              type: block.type === 'text' ? 'text_start' : 'thinking_start',
              contentIndex: index,
              partial,
            });
            for (let at = 0; at < text.length; at += textWidth) {
              settings.signal?.throwIfAborted();
              const delta = text.slice(at, at + textWidth);
              if (pace)
                await delay(Math.max(1, Math.ceil((delta.length / 4) * pace)), settings.signal);
              if (current.type === 'text') current.text += delta;
              else current.thinking += delta;
              output.push({
                type: block.type === 'text' ? 'text_delta' : 'thinking_delta',
                contentIndex: index,
                delta,
                partial,
              });
            }
            output.push({
              type: block.type === 'text' ? 'text_end' : 'thinking_end',
              contentIndex: index,
              content: text,
              partial,
            });
          }
        }
        Object.assign(partial, message, { usage: usageFor(message, context, settings, model) });
        if (partial.stopReason === 'error' || partial.stopReason === 'aborted')
          output.push({ type: 'error', reason: partial.stopReason, error: partial });
        else
          output.push({
            type: 'done',
            reason: partial.stopReason === 'pending' ? 'stop' : partial.stopReason,
            message: partial,
          });
      } catch (error) {
        partial.stopReason = settings.signal?.aborted ? 'aborted' : 'error';
        partial.errorMessage = error instanceof Error ? error.message : String(error);
        partial.usage = usageFor(partial, context, settings, model);
        output.push({ type: 'error', reason: partial.stopReason, error: partial });
      }
    })();
    return output;
  };
  const resolve = async (
    step: FauxResponseStep,
    context: Context,
    settings: SimpleStreamOptions,
    model: Model,
  ) => (typeof step === 'function' ? await step(context, settings, state, model) : step);
  const stream: StreamFunction = (model, context, settings = {}) => {
    state.callCount++;
    const step = responses.shift() ?? fauxAssistantMessage('The task is complete.');
    if (settings.deferred) {
      const handle: DeferredHandle = {
        id: `deferred_${randomUUID()}`,
        api: model.api,
        provider: model.provider,
        modelId: model.id,
        pollAfterMs: options.deferred?.pollAfterMs ?? 25,
      };
      const snapshot: Context = {
        systemPrompt: context.systemPrompt,
        messages: structuredClone(context.messages),
        tools: context.tools?.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: structuredClone(tool.parameters),
        })),
      };
      deferred.set(handle.id, {
        handle,
        step,
        context: snapshot,
        settings: { ...settings, deferred: false },
        remaining: Math.max(0, options.deferred?.pendingFetches ?? 0),
        cancelled: false,
      });
      return render(model, context, settings, async () =>
        fauxAssistantMessage([], { stopReason: 'deferred', deferred: handle }),
      );
    }
    return render(model, context, settings, () => resolve(step, context, settings, model));
  };
  function getModel(): Model;
  function getModel(id: string): Model | undefined;
  function getModel(id?: string): Model | undefined {
    return id === undefined ? models[0] : models.find((model) => model.id === id);
  }
  return {
    api,
    provider,
    models,
    state,
    getModel,
    stream,
    streamSimple: stream,
    fetchDeferred: (model: Model, handle: DeferredHandle, settings: SimpleStreamOptions = {}) => {
      state.deferredFetchCount++;
      return render(model, { messages: [] }, settings, async () => {
        const saved = deferred.get(handle.id);
        if (
          !saved ||
          handle.provider !== model.provider ||
          handle.modelId !== model.id ||
          saved.handle.api !== model.api
        )
          throw new Error('MODEL_DEFERRED_NOT_FOUND');
        if (saved.cancelled)
          return fauxAssistantMessage([], {
            stopReason: 'aborted',
            errorMessage: 'Deferred request cancelled.',
          });
        if (saved.remaining-- > 0)
          return fauxAssistantMessage([], { stopReason: 'deferred', deferred: saved.handle });
        saved.result ??= await resolve(
          saved.step,
          saved.context,
          { ...saved.settings, ...settings, deferred: false },
          model,
        );
        return saved.result;
      });
    },
    cancelDeferred: async (
      model: Model,
      handle: DeferredHandle,
      settings: SimpleStreamOptions = {},
    ) => {
      settings.signal?.throwIfAborted();
      const saved = deferred.get(handle.id);
      if (!saved || saved.handle.provider !== model.provider || saved.handle.modelId !== model.id)
        throw new Error('MODEL_DEFERRED_NOT_FOUND');
      saved.cancelled = true;
      state.cancelledDeferred.push(structuredClone(handle));
    },
    setResponses: (items: FauxResponseStep[]) => {
      responses = [...items];
    },
    appendResponses: (items: FauxResponseStep[]) => {
      responses.push(...items);
    },
    getPendingResponseCount: () => responses.length,
  };
}
export function fauxProvider(options: RegisterFauxProviderOptions = {}): FauxProviderHandle {
  const core = createFauxCore(options);
  const provider = createProvider({
    id: core.provider,
    models: core.models,
    api: core,
    auth: {
      apiKey: {
        name: 'Local simulation',
        resolve: () => ({ auth: {}, source: 'Miao local simulation' }),
      },
    },
  });
  return { ...core, provider };
}
