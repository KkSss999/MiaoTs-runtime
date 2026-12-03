import type { Static, TSchema } from 'typebox';

/** Serialized model protocol owned by Miao. Historical transcript fields remain readable. */
export type Api = string;
export type ProviderId = string;
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ModelThinkingLevel = 'off' | ThinkingLevel;
export type CacheRetention = 'none' | 'short' | 'long';
export type ToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; function: { name: string } };
export type ProviderHeaders = Record<string, string | null>;
export type ProviderEnv = Record<string, string>;
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export interface TextContent {
  type: 'text';
  text: string;
  textSignature?: string;
}
export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
  /** Session-bound durable original; data is empty until request projection. */
  reference?: string;
  imageOccurrence?: string;
  bytes?: number;
}
export interface ThinkingContent {
  type: 'thinking';
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
}
export interface ToolCall {
  type: 'toolCall';
  id: string;
  name: string;
  arguments: Record<string, any>;
  /** Provider supplied malformed JSON; never dispatch this call. */
  invalidArguments?: string;
  thoughtSignature?: string;
  namespace?: string;
}
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  reasoning?: number;
  cacheWrite1h?: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}
export type StopReason =
  | 'pending'
  | 'stop'
  | 'length'
  | 'toolUse'
  | 'error'
  | 'aborted'
  | 'deferred';
export interface DeferredHandle {
  provider: string;
  modelId: string;
  api: string;
  id: string;
  expiresAt?: number;
  pollAfterMs?: number;
  data?: JsonValue;
}
export interface UserMessage {
  role: 'user';
  content: string | (TextContent | ImageContent)[];
  timestamp: number;
}
export interface AssistantMessage {
  role: 'assistant';
  content: (TextContent | ThinkingContent | ToolCall)[];
  api: Api;
  provider: string;
  model: string;
  usage: Usage;
  stopReason: StopReason;
  timestamp: number;
  responseModel?: string;
  responseId?: string;
  providerThinkingLevel?: string;
  errorMessage?: string;
  rawStopReason?: string;
  endTurn?: boolean;
  deferred?: DeferredHandle;
  diagnostics?: readonly Record<string, unknown>[];
}
export interface ToolResultMessage<TDetails = any> {
  role: 'toolResult';
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  details?: TDetails;
  usage?: Usage;
  addedToolNames?: string[];
  isError: boolean;
  timestamp: number;
}
export type Message = UserMessage | AssistantMessage | ToolResultMessage;
export interface Tool<TParameters extends TSchema = TSchema> {
  name: string;
  description: string;
  parameters: TParameters;
}
export interface Context {
  systemPrompt?: string;
  messages: Message[];
  tools?: Tool[];
}
export interface ModelCostRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
}
export interface ModelCost extends ModelCostRates {
  tiers?: readonly (ModelCostRates & { minInputTokens: number })[];
}
export interface Model<TApi extends Api = Api> {
  id: string;
  name: string;
  api: TApi;
  provider: string;
  baseUrl: string;
  reasoning: boolean;
  input: ('text' | 'image')[];
  cost: ModelCost;
  contextWindow: number;
  maxTokens: number;
  samplingParams?: Record<string, unknown>;
  headers?: Record<string, string>;
  thinkingLevelMap?: Partial<Record<ModelThinkingLevel, string | null>>;
  compat?: Record<string, unknown>;
}
export interface ThinkingBudgets {
  minimal?: number;
  low?: number;
  medium?: number;
  high?: number;
  xhigh?: number;
  max?: number;
}
export interface ProviderResponse {
  status: number;
  headers: Record<string, string>;
}
export interface SimpleStreamOptions {
  signal?: AbortSignal;
  apiKey?: string;
  fetch?: typeof globalThis.fetch;
  env?: ProviderEnv;
  headers?: ProviderHeaders;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  samplingParams?: Record<string, unknown>;
  timeoutMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  sessionId?: string;
  metadata?: Record<string, string>;
  reasoning?: ModelThinkingLevel;
  thinkingBudgets?: ThinkingBudgets;
  toolChoice?: ToolChoice;
  cacheRetention?: CacheRetention;
  deferred?: boolean;
  transport?: 'sse' | 'websocket' | 'websocket-cached' | 'auto';
  onPayload?: (payload: unknown, model: Model<Api>) => unknown | Promise<unknown>;
  onResponse?: (response: ProviderResponse, model: Model<Api>) => void | Promise<void>;
  transformHeaders?: (headers: ProviderHeaders) => ProviderHeaders | Promise<ProviderHeaders>;
}
export type StreamOptions = SimpleStreamOptions;
export type ApiStreamOptions = SimpleStreamOptions;
export type DeferredFetchOptions = SimpleStreamOptions;
export type DeferredCancelOptions = SimpleStreamOptions;
export type AssistantMessageEvent =
  | { type: 'start'; partial: AssistantMessage }
  | {
      type: 'text_start' | 'thinking_start' | 'toolcall_start';
      contentIndex: number;
      partial: AssistantMessage;
    }
  | {
      type: 'text_delta' | 'thinking_delta' | 'toolcall_delta';
      contentIndex: number;
      delta: string;
      partial: AssistantMessage;
    }
  | {
      type: 'text_end' | 'thinking_end';
      contentIndex: number;
      content: string;
      partial: AssistantMessage;
    }
  | { type: 'toolcall_end'; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
  | { type: 'done'; reason: 'stop' | 'length' | 'toolUse' | 'deferred'; message: AssistantMessage }
  | { type: 'error'; reason: 'error' | 'aborted'; error: AssistantMessage };
export interface AssistantMessageEventStream extends AsyncIterable<AssistantMessageEvent> {
  push(event: AssistantMessageEvent): void;
  end(message?: AssistantMessage): void;
  result(): Promise<AssistantMessage>;
}
export type StreamFunction<
  TApi extends Api = Api,
  TOptions extends SimpleStreamOptions = SimpleStreamOptions,
> = (model: Model<TApi>, context: Context, options?: TOptions) => AssistantMessageEventStream;
export interface ProviderStreams {
  stream: StreamFunction;
  streamSimple: StreamFunction;
  fetchDeferred?: (
    model: Model,
    handle: DeferredHandle,
    options?: DeferredFetchOptions,
  ) => AssistantMessageEventStream;
  cancelDeferred?: (
    model: Model,
    handle: DeferredHandle,
    options?: DeferredCancelOptions,
  ) => Promise<void>;
}
export type ToolArguments<T extends Tool> = Static<T['parameters']>;
