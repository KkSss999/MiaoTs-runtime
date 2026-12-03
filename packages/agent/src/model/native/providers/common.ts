import { createAssistantMessageEventStream } from '../event-stream';
import { calculateCost } from '../models';
import type {
  Api,
  Model,
  Context,
  SimpleStreamOptions,
  AssistantMessage,
  AssistantMessageEventStream,
  ToolCall,
  Usage,
  TextContent,
  ImageContent,
} from '../types';
import { visibleImageContent } from '../image-projection';

type JsonObject = Record<string, any>;
export type { JsonObject };
export function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
}
export function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}
export function blankUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
export function pricedUsage(model: Model<Api>, values: Partial<Usage>): Usage {
  const usage = { ...blankUsage(), ...values };
  usage.cost = calculateCost(model, usage);
  return usage;
}
export function endpoint(baseUrl: string, suffix: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  return base.endsWith(suffix) ? base : `${base}/${suffix}`;
}
export function imageUrl(image: { mimeType: string; data: string }): string {
  return `data:${image.mimeType};base64,${image.data}`;
}
export function textOf(content: Array<{ type: string; text?: string }>): string {
  return content
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('\n');
}
/** Keep transcript data untouched while making unsupported image input explicit to the model. */
export function visibleContent(
  content: readonly (TextContent | ImageContent)[],
  model: Model<Api>,
  source: 'user' | 'tool',
): (TextContent | ImageContent)[] {
  return visibleImageContent(content, model.input.includes('image'), source);
}
export function sameRoute(message: AssistantMessage, model: Model<Api>): boolean {
  return message.provider === model.provider && message.api === model.api;
}
export function reasoningLevel(
  model: Model<Api>,
  options: SimpleStreamOptions,
): string | undefined {
  if (!model.reasoning || !options.reasoning || options.reasoning === 'off') return undefined;
  const mapped = model.thinkingLevelMap?.[options.reasoning];
  return mapped === null ? undefined : (mapped ?? options.reasoning);
}
export type OutputTokenField = 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens';
export type WireProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages';
const ANTHROPIC_EVENTS = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
]);
/**
 * Name the protocol an SSE event belongs to.
 *
 * Only payload-carrying markers count. A stream may carry `ping` keepalives from a compatible
 * proxy, and tolerating an unknown event is still forward compatibility; tolerating a known
 * other protocol is what silently turned a mismatched stream into an empty reply.
 */
export function wireProtocol(event: JsonObject): WireProtocol | undefined {
  if (Array.isArray(event.choices)) return 'openai-completions';
  const type = typeof event.type === 'string' ? event.type : '';
  if (type.startsWith('response.')) return 'openai-responses';
  return ANTHROPIC_EVENTS.has(type) ? 'anthropic-messages' : undefined;
}
/** Resolve a caller allowance against a known model cap without creating a larger allowance. */
export function outputTokenLimit(model: Model<Api>, options: SimpleStreamOptions): number {
  const requested = options.maxTokens;
  if (requested !== undefined && (!Number.isSafeInteger(requested) || requested < 1))
    throw new Error('MODEL_OUTPUT_LIMIT_INVALID: maxTokens must be a positive integer.');
  const known =
    Number.isFinite(model.maxTokens) && model.maxTokens > 0
      ? Math.floor(model.maxTokens)
      : undefined;
  if (known !== undefined && (!Number.isSafeInteger(known) || known < 1))
    throw new Error('MODEL_OUTPUT_LIMIT_INVALID: The model output cap is invalid.');
  const limit = requested !== undefined ? Math.min(requested, known ?? requested) : known;
  if (limit === undefined)
    throw new Error(
      'MODEL_OUTPUT_LIMIT_UNAVAILABLE: Supply an explicit output allowance for this model.',
    );
  return limit;
}
function validateOutputLimit(payload: unknown, field: OutputTokenField, limit: number): JsonObject {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new Error('MODEL_OUTPUT_LIMIT_INVALID: Provider payload must be an object.');
  const body = payload as JsonObject;
  for (const alternative of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    if (alternative !== field && Object.hasOwn(body, alternative))
      throw new Error(`MODEL_OUTPUT_LIMIT_CONFLICT: ${alternative} conflicts with ${field}.`);
  }
  if (
    !Object.hasOwn(body, field) ||
    !Number.isSafeInteger(body[field]) ||
    body[field] < 1 ||
    body[field] > limit
  )
    throw new Error(
      `MODEL_OUTPUT_LIMIT_INVALID: ${field} must be a positive integer no greater than ${limit}.`,
    );
  return body;
}

/** One response's ordered content and event projection. Raw partial tool JSON never authorizes execution. */
export class CompletionBuilder {
  readonly message: AssistantMessage;
  private readonly blocks = new Map<string, number>();
  private readonly arguments = new Map<number, string>();
  private readonly ended = new Set<number>();
  completed = false;
  constructor(
    readonly model: Model<Api>,
    readonly output: AssistantMessageEventStream,
  ) {
    this.message = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: 'pending',
      usage: blankUsage(),
    };
    output.push({ type: 'start', partial: this.message });
  }
  index(key: string): number | undefined {
    return this.blocks.get(key);
  }
  text(key: string, delta = '', signature?: string): number {
    let index = this.blocks.get(key);
    if (index === undefined) {
      index = this.message.content.length;
      this.blocks.set(key, index);
      this.message.content.push({ type: 'text', text: '' });
      this.output.push({ type: 'text_start', contentIndex: index, partial: this.message });
    }
    const block = this.message.content[index]!;
    if (block.type !== 'text') throw new Error('Provider changed a content block type.');
    if (signature !== undefined) block.textSignature = signature;
    if (delta) {
      block.text += delta;
      this.output.push({ type: 'text_delta', contentIndex: index, delta, partial: this.message });
    }
    return index;
  }
  thinking(key: string, delta = '', signature?: string, redacted?: boolean): number {
    let index = this.blocks.get(key);
    if (index === undefined) {
      index = this.message.content.length;
      this.blocks.set(key, index);
      this.message.content.push({ type: 'thinking', thinking: '' });
      this.output.push({ type: 'thinking_start', contentIndex: index, partial: this.message });
    }
    const block = this.message.content[index]!;
    if (block.type !== 'thinking') throw new Error('Provider changed a reasoning block type.');
    if (signature !== undefined) block.thinkingSignature = signature;
    if (redacted !== undefined) block.redacted = redacted;
    if (delta) {
      block.thinking += delta;
      this.output.push({
        type: 'thinking_delta',
        contentIndex: index,
        delta,
        partial: this.message,
      });
    }
    return index;
  }
  tool(key: string, id?: string, name?: string, delta = '', completeArguments?: unknown): number {
    let index = this.blocks.get(key);
    if (index === undefined) {
      index = this.message.content.length;
      this.blocks.set(key, index);
      this.message.content.push({
        type: 'toolCall',
        id: id ?? '',
        name: name ?? '',
        arguments: {},
      });
      this.output.push({ type: 'toolcall_start', contentIndex: index, partial: this.message });
    }
    const block = this.message.content[index]!;
    if (block.type !== 'toolCall') throw new Error('Provider changed a tool block type.');
    if (id) block.id = id;
    if (name) block.name = name;
    if (delta) {
      this.arguments.set(index, (this.arguments.get(index) ?? '') + delta);
      this.output.push({
        type: 'toolcall_delta',
        contentIndex: index,
        delta,
        partial: this.message,
      });
    }
    if (completeArguments !== undefined) {
      this.arguments.set(
        index,
        typeof completeArguments === 'string'
          ? completeArguments
          : JSON.stringify(completeArguments),
      );
    }
    return index;
  }
  end(key: string): void {
    const index = this.blocks.get(key);
    if (index !== undefined) this.endIndex(index);
  }
  private endIndex(index: number): void {
    if (this.ended.has(index)) return;
    const block = this.message.content[index]!;
    if (block.type === 'text')
      this.output.push({
        type: 'text_end',
        contentIndex: index,
        content: block.text,
        partial: this.message,
      });
    else if (block.type === 'thinking')
      this.output.push({
        type: 'thinking_end',
        contentIndex: index,
        content: block.thinking,
        partial: this.message,
      });
    else {
      if (!block.id || !block.name)
        throw new Error('Provider returned an incomplete tool-call identity.');
      const raw = this.arguments.get(index);
      try {
        const args: unknown = raw !== undefined ? JSON.parse(raw) : block.arguments;
        if (!args || typeof args !== 'object' || Array.isArray(args))
          throw new Error('Tool arguments must be a JSON object.');
        block.arguments = args as Record<string, unknown>;
      } catch (error) {
        block.arguments = {};
        block.invalidArguments = error instanceof Error ? error.message : String(error);
      }
      this.output.push({
        type: 'toolcall_end',
        contentIndex: index,
        toolCall: block as ToolCall,
        partial: this.message,
      });
    }
    this.ended.add(index);
  }
  finish(): void {
    if (!this.completed) throw new Error('Provider stream ended before its completion marker.');
    for (let index = 0; index < this.message.content.length; index++) this.endIndex(index);
    if (this.message.stopReason === 'pending')
      this.message.stopReason = this.message.content.some((block) => block.type === 'toolCall')
        ? 'toolUse'
        : 'stop';
    const reason = this.message.stopReason;
    if (reason === 'error' || reason === 'aborted')
      this.output.push({ type: 'error', reason, error: this.message });
    else this.output.push({ type: 'done', reason, message: this.message });
  }
}

interface StreamAdapter {
  suffix: string;
  /** The protocol this adapter emits. A stream carrying another one is a failure, not an empty turn. */
  protocol: WireProtocol;
  outputTokenField:
    | OutputTokenField
    | ((model: Model<Api>, options: SimpleStreamOptions) => OutputTokenField);
  headers(model: Model<Api>, options: SimpleStreamOptions): Record<string, string>;
  payload(model: Model<Api>, context: Context, options: SimpleStreamOptions): JsonObject;
  validatePayload?(payload: JsonObject): void;
  event(event: JsonObject, builder: CompletionBuilder, options: SimpleStreamOptions): void;
  json?(body: JsonObject, builder: CompletionBuilder, options: SimpleStreamOptions): void;
}
export function nativeStream(
  adapter: StreamAdapter,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions = {},
): AssistantMessageEventStream {
  const controller = new AbortController();
  const output = createAssistantMessageEventStream((reason) => controller.abort(reason));
  const builder = new CompletionBuilder(model, output);
  const level = reasoningLevel(model, options);
  if (level) builder.message.providerThinkingLevel = level;
  void (async () => {
    const abort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    let timeout =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => controller.abort(new Error('Provider request timed out.')),
            options.timeoutMs,
          );
    try {
      controller.signal.throwIfAborted();
      if (options.deferred)
        throw new Error('Native HTTP providers do not support deferred requests.');
      const outputLimit = outputTokenLimit(model, options);
      const outputField =
        typeof adapter.outputTokenField === 'function'
          ? adapter.outputTokenField(model, options)
          : adapter.outputTokenField;
      if (!['max_tokens', 'max_completion_tokens', 'max_output_tokens'].includes(outputField))
        throw new Error('MODEL_OUTPUT_LIMIT_FIELD_INVALID');
      let payload: unknown = adapter.payload(model, context, options);
      const altered = await options.onPayload?.(payload, model);
      if (altered !== undefined) payload = altered;
      // Audit the exact serialized bytes: hooks, getters and toJSON cannot enlarge the allowance.
      const body = JSON.stringify(payload);
      const finalPayload = validateOutputLimit(
        body === undefined ? undefined : JSON.parse(body),
        outputField,
        outputLimit,
      );
      adapter.validatePayload?.(finalPayload);
      const headers = new Headers(adapter.headers(model, options));
      for (const [name, value] of Object.entries({ ...model.headers, ...options.headers })) {
        if (value === null) headers.delete(name);
        else if (value !== undefined) headers.set(name, value);
      }
      const response = await request(
        endpoint(model.baseUrl, adapter.suffix),
        { method: 'POST', headers, body, signal: controller.signal },
        options,
      );
      // This deadline covers connection and response headers. Streaming has its own
      // inactivity and total budgets, so an active long answer must not be cut off.
      if (timeout !== undefined) clearTimeout(timeout);
      timeout = undefined;
      await options.onResponse?.(
        { status: response.status, headers: Object.fromEntries(response.headers.entries()) },
        model,
      );
      if (!response.ok)
        throw new Error(
          `Provider HTTP ${response.status}: ${(await response.text()).slice(0, 8192)}`,
        );
      if ((response.headers.get('content-type') ?? '').includes('application/json')) {
        const body = object(await response.json());
        if (body.error) throw new Error(errorText(body.error));
        if (!adapter.json) throw new Error('Provider returned JSON instead of its event stream.');
        adapter.json(body, builder, options);
      } else {
        for await (const event of sse(response, controller.signal)) {
          if (event === '[DONE]') {
            builder.completed = true;
            continue;
          }
          const parsed = object(JSON.parse(event));
          if (parsed.error || parsed.type === 'error')
            throw new Error(errorText(parsed.error ?? parsed));
          const seen = wireProtocol(parsed);
          if (seen && seen !== adapter.protocol)
            throw new Error(
              `MODEL_PROTOCOL_MISMATCH: configured ${adapter.protocol}, provider sent ${seen}.`,
            );
          adapter.event(parsed, builder, options);
        }
      }
      controller.signal.throwIfAborted();
      builder.finish();
    } catch (error) {
      const reason = options.signal?.aborted ? 'aborted' : 'error';
      builder.message.stopReason = reason;
      builder.message.errorMessage = error instanceof Error ? error.message : String(error);
      output.push({ type: 'error', reason, error: builder.message });
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abort);
      controller.abort();
    }
  })();
  return output;
}
export function errorText(value: unknown): string {
  const error = object(value);
  if (
    typeof error.message === 'string' &&
    (typeof error.type === 'string' || typeof error.code === 'string')
  )
    return JSON.stringify({
      error: {
        message: error.message,
        ...(typeof error.type === 'string' ? { type: error.type } : {}),
        ...(typeof error.code === 'string' ? { code: error.code } : {}),
        ...(typeof error.request_id === 'string' ? { request_id: error.request_id } : {}),
      },
    });
  return typeof error.message === 'string'
    ? error.message
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);
}
function waitForRetry(delay: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, delay);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
async function request(
  url: string,
  init: RequestInit,
  options: SimpleStreamOptions,
): Promise<Response> {
  const maxRetries = options.maxRetries ?? 2;
  const withinCap = (delay: number) =>
    options.maxRetryDelayMs === 0 || delay <= (options.maxRetryDelayMs ?? 60000);
  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    let response: Response;
    try {
      response = await (options.fetch ?? globalThis.fetch)(url, init);
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (
        init.signal?.aborted ||
        name === 'AbortError' ||
        name === 'TimeoutError' ||
        attempt >= maxRetries
      )
        throw error;
      const delay = Math.min(500 * 2 ** attempt, 8000);
      if (!withinCap(delay)) throw error;
      await waitForRetry(delay, init.signal);
      continue;
    }
    if (
      attempt >= maxRetries ||
      ![408, 409, 429, 500, 502, 503, 504, 529].includes(response.status)
    )
      return response;
    const raw = response.headers.get('retry-after');
    const rawMs = response.headers.get('retry-after-ms');
    const requested =
      rawMs !== null
        ? Number(rawMs)
        : raw !== null
          ? Number.isFinite(Number(raw))
            ? Number(raw) * 1000
            : Date.parse(raw) - Date.now()
          : Math.min(500 * 2 ** attempt, 8000);
    const delay = Math.max(0, Number.isFinite(requested) ? requested : 500);
    if (!withinCap(delay)) return response;
    await response.body?.cancel();
    await waitForRetry(delay, init.signal);
  }
}
/** Incremental UTF-8 SSE decoder; handles split delimiters, CRLF, comments and multiline data. */
async function* sse(response: Response, signal: AbortSignal): AsyncGenerator<string> {
  if (!response.body) throw new Error('Provider returned an empty response body.');
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffer = '',
    data: string[] = [];
  const line = (value: string): string | undefined => {
    if (value === '') {
      if (!data.length) return;
      const result = data.join('\n');
      data = [];
      return result;
    }
    if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
  };
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (buffer.length > 16 * 1024 * 1024) throw new Error('Provider SSE event exceeds 16 MiB.');
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        let value = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (value.endsWith('\r')) value = value.slice(0, -1);
        const event = line(value);
        if (event !== undefined) yield event;
      }
      if (chunk.done) {
        if (buffer) {
          const event = line(buffer.replace(/\r$/, ''));
          if (event !== undefined) yield event;
        }
        const event = line('');
        if (event !== undefined) yield event;
        return;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {}
    reader.releaseLock();
  }
}
