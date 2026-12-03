import {
  Agent,
  convertToLlm,
  type AgentMessage,
  type AgentTool,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type StreamFn,
  type ThinkingLevel as PiThinkingLevel,
  type ToolExecutionMode,
  type AgentLoopTurnUpdate,
  type AgentOptions,
  type PrepareNextTurnContext,
  type ShouldStopAfterTurnContext,
} from '../core';
import type { Api, Model } from '../model/native/index';
import type { AgentAuthProvider } from '../model/auth-provider';

export interface AgentFactoryOptions {
  /** Application transport factory. The default loop is used by the execution worker. */
  create?: (options: Omit<AgentFactoryOptions, 'create'>) => Agent;
  sessionId: string;
  systemPrompt: string;
  model: Model<Api>;
  tools: AgentTool[];
  streamFn: StreamFn;
  authProvider: AgentAuthProvider;
  toolExecution?: ToolExecutionMode;
  toolResultAuthority?: AgentOptions['toolResultAuthority'];
  maxParallelToolCalls?: number;
  /** Main retains the transcript; an execution only needs the unsummarized active suffix. */
  getExecutionHistoryStart?: () => number;
  /** Actual provider context at a remote request boundary, after projection/conversion. */
  onRequestStart?: (model: Model<Api>, context: import('../model/native/index').Context) => void;
  /**
   * Reasoning level for the agent's first turn.
   *
   * Passed explicitly rather than relying on the executor default: Miao records the
   * level on the session, and the two must not be able to disagree.
   */
  thinkingLevel?: PiThinkingLevel | 'off';
  transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
  prepareRequest?: AgentOptions['prepareRequest'];
  beforeToolCall?: (
    context: BeforeToolCallContext,
    signal?: AbortSignal,
  ) => Promise<BeforeToolCallResult | undefined>;
  afterToolCall?: (
    context: AfterToolCallContext,
    signal?: AbortSignal,
  ) => Promise<AfterToolCallResult | undefined>;
  prepareNextTurnWithContext?: (
    context: PrepareNextTurnContext,
    signal?: AbortSignal,
  ) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
  /**
   * Called after each turn completes, before the follow-up queue is polled.
   *
   * Returning `true` ends the run for a Host-managed wait. Otherwise Miao uses
   * this boundary to queue bounded corrections. See MiaoAgent.shouldStopAfterTurn.
   */
  shouldStopAfterTurn?: (
    context: ShouldStopAfterTurnContext,
    signal?: AbortSignal,
  ) => Promise<boolean> | boolean;
  retryAfterError?: AgentOptions['retryAfterError'];
  retryAfterLength?: AgentOptions['retryAfterLength'];
}

/** Constructs the Miao-owned loop, or the Host's remote transcript projection. */
export function createAgent(options: AgentFactoryOptions): Agent {
  if (options.create) {
    const { create, ...local } = options;
    return create(local);
  }
  return new Agent({
    sessionId: options.sessionId,
    initialState: {
      systemPrompt: options.systemPrompt,
      model: options.model,
      messages: [],
      tools: options.tools,
      thinkingLevel: options.thinkingLevel ?? 'off',
    },
    streamFn: options.streamFn,
    getApiKey: (provider) => options.authProvider.getApiKey(provider),
    onRequestStart: options.onRequestStart,
    transformContext: options.transformContext,
    prepareRequest: options.prepareRequest,
    convertToLlm,
    toolExecution: options.toolExecution ?? 'parallel',
    toolResultAuthority: options.toolResultAuthority,
    maxParallelToolCalls: options.maxParallelToolCalls ?? 4,
    beforeToolCall: options.beforeToolCall,
    afterToolCall: options.afterToolCall,
    prepareNextTurnWithContext: options.prepareNextTurnWithContext,
    shouldStopAfterTurn: options.shouldStopAfterTurn,
    retryAfterError: options.retryAfterError,
    retryAfterLength: options.retryAfterLength,
  });
}
