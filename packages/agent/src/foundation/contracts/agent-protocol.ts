import type { Static, TSchema } from 'typebox';
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  ImageContent,
  Message,
  Model,
  SimpleStreamOptions,
  TextContent,
  Tool,
  ToolCall,
  ToolResultMessage,
  Usage,
} from './model-protocol';
import type { PluginToolInvocationMetadata } from './tool-metadata';
import type { MiaoAgentError } from './agent/errors';

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
/** Callable tools belong to the Miao execution protocol. Host tools are adapted structurally. */
export type ToolExecutionMode = 'parallel' | 'sequential';
export interface AgentToolResult<TDetails = any> {
  content: (TextContent | ImageContent)[];
  details: TDetails;
  usage?: Usage;
  addedToolNames?: string[];
  terminate?: boolean;
}
/** A runtime-scoped call through the active turn's tool policy. */
export type InvokeTool = (
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<{ result: AgentToolResult; isError: boolean; terminate: boolean }>;
export interface AgentTool<
  TParameters extends TSchema = TSchema,
  TDetails = any,
> extends Tool<TParameters> {
  label: string;
  /** Immutable invocation provenance supplied by the registered plugin adapter. */
  auditMetadata?: PluginToolInvocationMetadata;
  prepareArguments?(args: unknown): Static<TParameters>;
  execute(
    callId: string,
    params: Static<TParameters>,
    signal?: AbortSignal,
    onUpdate?: (result: AgentToolResult<TDetails>) => void,
    invokeTool?: InvokeTool,
  ): Promise<AgentToolResult<TDetails>>;
  executionMode?: ToolExecutionMode;
  /** Host-declared targets for an exclusive tool. No recursive invocation. */
  subtools?: readonly string[];
  executionResource?(args: unknown): string | undefined;
  replay?: 'never' | 'safe';
}
export type QueueMode = 'all' | 'one-at-a-time';
export interface CompactionSummaryMessage {
  role: 'compactionSummary';
  summary: string;
  tokensBefore: number;
  timestamp: number;
}
export interface BranchSummaryMessage {
  role: 'branchSummary';
  summary: string;
  fromId: string | null;
  timestamp: number;
}
export interface CustomMessage {
  role: 'custom';
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  details?: unknown;
  timestamp: number;
}
export interface BashExecutionMessage {
  role: 'bashExecution';
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  excludeFromContext?: boolean;
  timestamp: number;
}
export type AgentMessage =
  | Message
  | CompactionSummaryMessage
  | BranchSummaryMessage
  | CustomMessage
  | BashExecutionMessage;
export type StreamFn = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

export interface AgentContext {
  systemPrompt: string;
  messages: AgentMessage[];
  tools?: AgentTool[];
}
export interface BeforeToolCallContext {
  assistantMessage: AssistantMessage;
  toolCall: ToolCall;
  args: unknown;
  context: AgentContext;
}
export interface BeforeToolCallResult {
  block?: boolean;
  reason?: string;
  terminate?: boolean;
}
export interface AfterToolCallContext extends BeforeToolCallContext {
  result: AgentToolResult;
  isError: boolean;
  /** False only when the Agent loop never invoked the selected tool handler. */
  dispatched: boolean;
  /** Verified by the injected result authority; normalization must not reissue its receipt. */
  retainedResult?: AgentToolResult;
}
export interface ToolResultAuthorityContext {
  toolCallId: string;
  toolName: string;
}
export interface ToolResultAuthority {
  retainFailure(
    error: unknown,
    invocation: ToolResultAuthorityContext,
  ): AgentToolResult | undefined;
  retainResult(
    result: AgentToolResult,
    invocation: ToolResultAuthorityContext,
  ): AgentToolResult | undefined;
}
export interface AfterToolCallResult {
  content?: (TextContent | ImageContent)[];
  details?: unknown;
  isError?: boolean;
  usage?: Usage;
  terminate?: boolean;
}
export interface ShouldStopAfterTurnContext {
  message: AssistantMessage;
  toolResults: ToolResultMessage[];
  context: AgentContext;
  newMessages: AgentMessage[];
  /** Exact route and budget snapshot used for the request that just finished. */
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  maxOutputTokens?: number;
}
export type PrepareNextTurnContext = ShouldStopAfterTurnContext;
export interface AgentLoopTurnUpdate {
  context?: AgentContext;
  model?: Model<Api>;
  thinkingLevel?: ThinkingLevel;
}
export interface PrepareAgentRequestInput {
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  systemPrompt: string;
  messages: readonly AgentMessage[];
  tools: readonly AgentTool[];
}
export interface PreparedAgentRequest {
  context: Context;
  /** A subset of the current authorized handlers, never new handlers from a contribution. */
  tools: AgentTool[];
  maxOutputTokens?: number;
  manifest?: unknown;
  snapshot?: unknown;
}
/** Executable handlers never cross this boundary. The receiver binds its own matching handlers. */
export interface PreparedAgentRequestWire {
  preparationProtocol: 1;
  context: Context;
  toolNames: string[];
  toolSchemaHash: string;
  maxOutputTokens?: number;
  manifest?: unknown;
  snapshot?: unknown;
}
export interface AgentState {
  systemPrompt: string;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  tools: AgentTool[];
  messages: AgentMessage[];
  isStreaming: boolean;
  streamingMessage?: AgentMessage;
  pendingToolCalls: Set<string>;
  errorMessage?: string;
}
export type AgentEvent =
  | { type: 'agent_start' }
  | { type: 'agent_end'; messages: AgentMessage[]; error?: MiaoAgentError }
  | { type: 'turn_start' }
  | { type: 'turn_end'; message: AgentMessage; toolResults: ToolResultMessage[] }
  | { type: 'message_start' | 'message_end'; message: AgentMessage }
  | { type: 'message_update'; message: AgentMessage; assistantMessageEvent: AssistantMessageEvent }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: unknown }
  | {
      type: 'tool_execution_update';
      toolCallId: string;
      toolName: string;
      args: unknown;
      partialResult: AgentToolResult;
    }
  | {
      type: 'tool_execution_end';
      toolCallId: string;
      toolName: string;
      result: AgentToolResult;
      isError: boolean;
    };

/** Runtime only uses existence/cwd; concrete filesystem and shell APIs belong to the Host. */
export interface ExecutionEnv {
  readonly cwd: string;
}
export interface AgentOptions {
  initialState: Pick<AgentState, 'model'> &
    Partial<Pick<AgentState, 'systemPrompt' | 'thinkingLevel' | 'tools' | 'messages'>>;
  streamFn: StreamFn;
  convertToLlm?(messages: AgentMessage[]): Message[] | Promise<Message[]>;
  transformContext?(messages: AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]>;
  prepareRequest?(
    input: PrepareAgentRequestInput,
    signal: AbortSignal,
  ): Promise<PreparedAgentRequest>;
  toolResultAuthority?: ToolResultAuthority;
  getApiKey?(provider: string): string | undefined | Promise<string | undefined>;
  onRequestStart?(model: Model<Api>, context: Context): void | Promise<void>;
  beforeToolCall?(
    value: BeforeToolCallContext,
    signal?: AbortSignal,
  ): Promise<BeforeToolCallResult | undefined>;
  afterToolCall?(
    value: AfterToolCallContext,
    signal?: AbortSignal,
  ): Promise<AfterToolCallResult | undefined>;
  prepareNextTurnWithContext?(
    value: PrepareNextTurnContext,
    signal?: AbortSignal,
  ): AgentLoopTurnUpdate | undefined | Promise<AgentLoopTurnUpdate | undefined>;
  prepareNextTurn?(
    signal?: AbortSignal,
  ): AgentLoopTurnUpdate | undefined | Promise<AgentLoopTurnUpdate | undefined>;
  shouldStopAfterTurn?(
    value: ShouldStopAfterTurnContext,
    signal?: AbortSignal,
  ): boolean | Promise<boolean>;
  /** Retry one persisted context-overflow attempt after the Host repairs the projection. */
  retryAfterError?(
    value: ShouldStopAfterTurnContext,
    signal?: AbortSignal,
  ): boolean | Promise<boolean>;
  /** Retry an early length response without adding a synthetic user turn. */
  retryAfterLength?(
    value: ShouldStopAfterTurnContext,
    signal?: AbortSignal,
  ): boolean | Promise<boolean>;
  sessionId?: string;
  toolExecution?: ToolExecutionMode;
  maxParallelToolCalls?: number;
  steeringMode?: QueueMode;
  followUpMode?: QueueMode;
}
