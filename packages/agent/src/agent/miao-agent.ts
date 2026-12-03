import { retainMessageImages } from '../context/images';
import {
  ContextPreparationError,
  ContextService,
  type ContextServiceOptions,
  type ContextServiceSnapshot,
  type SourcedContextContribution,
  type PreparedContext,
} from '../context/context-service';
import { toContextModelDescriptor, type RunBinding, type ContextReadInput } from '../contracts';
import { transcriptHash } from '../context/projection';
import { inputTags } from '../sessions/input-tags';
import { toolResultStatus } from '../harness/result-status';
import {
  convertToLlm,
  type Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type ShouldStopAfterTurnContext,
  type ThinkingLevel as PiThinkingLevel,
} from '../core';
import {
  validateToolArguments,
  type Api,
  type Model,
  type AssistantMessage,
} from '../model/native/index';
import { contextHash } from '../context/fingerprint';
import {
  classifyAgentError,
  AGENT_INPUT_LIMITS,
  operationResultStatus,
  emptySessionUsage,
  emptyUsage,
  safeAgentError,
  type AgentRunId,
  type AgentImage,
  type AgentQueuedInput,
  type AgentSessionId,
  type MiaoAgentError,
  type MiaoAgentEvent,
  type MiaoAgentState,
  type MiaoAgentStatus,
  type MiaoModelConfig,
  type MiaoSessionUsage,
  type MiaoUsage,
} from '../foundation/contracts/index';
import {
  canonicalizeAgentTerminalError,
  type AgentTranscriptTerminalError,
} from '../sessions/session-store';
import { adaptAgentEvent, terminalResponseError } from '../events/event-adapter';
import type { MiaoAgentEventBus } from '../events/runtime-events';
import { accrueUsage, isCountableUsage, toMiaoUsage } from '../usage/usage';
import { addUsage } from '../foundation/contracts/agent/usage';
import type {
  ContextManager,
  ContextTransformInfo,
  PendingCompactionRequest,
} from '../context/context-manager';
import { estimateTextTokens } from '../context/estimate';
import { ContextMetricsTracker } from '../context/metrics';
import { spillToolResult, type ContextResultStore } from '../context/spill';
import { guardContextRequest } from '../context/request-admission';
import { requestOutputBudget } from '../context/settings';
import { createAgent, type AgentFactoryOptions } from './agent-factory';
import { AgentRuntimeError, AgentRuntimeAdmissionError } from '../errors/agent-errors';

export type { ToolCallAudit } from '../contracts/capabilities';
import type { ToolCallAudit } from '../contracts/capabilities';

export interface MiaoAgentOptions {
  createAgent?: AgentFactoryOptions['create'];
  sessionId: AgentSessionId;
  workspaceId: string;
  model: MiaoModelConfig;
  nativeModel: Model<Api>;
  systemPrompt: string;
  tools: AgentTool[];
  streamFn: AgentFactoryOptions['streamFn'];
  authProvider: AgentFactoryOptions['authProvider'];
  events: MiaoAgentEventBus;
  toolExecution?: AgentFactoryOptions['toolExecution'];
  toolResultAuthority?: AgentFactoryOptions['toolResultAuthority'];
  transformContext?: AgentFactoryOptions['transformContext'];
  /** Context management. When present it owns `transformContext`. */
  contextManager?: ContextManager;
  contextService?: ContextService;
  contextOptions?: Pick<
    ContextServiceOptions,
    'resolveTextTokenizer' | 'resolveRequestTokenizer' | 'policy' | 'compactionPolicy'
  >;
  getContextBinding?: () => RunBinding;
  getContextPolicy?: () => { id: string; version: string | number } | undefined;
  getContextContributions?: (
    input: ContextReadInput,
  ) => readonly SourcedContextContribution[] | Promise<readonly SourcedContextContribution[]>;
  /** Audit / policy hook. Return `{ block: true }` to prevent execution. */
  onBeforeToolCall?: (audit: ToolCallAudit) => { block?: boolean; reason?: string } | undefined;
  /** Host-owned, argument-aware read classification for multiplexed plugin tools. */
  isReadOnlyPluginCall?: (audit: ToolCallAudit) => boolean;
  onPluginBeforeToolCall?: (
    context: BeforeToolCallContext,
    signal?: AbortSignal,
  ) => Promise<BeforeToolCallResult | undefined>;
  onAgentEvent?: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void;
  onOwnerAnswerModelContext?: (
    answer: import('../foundation/contracts/index').AgentOwnerAnswer,
    inputId: string,
    runId: string | null,
  ) => void;
  onAfterToolCall?: (audit: ToolCallAudit) => void;
  beforeContextRetry?: () => Promise<void>;
  canRetryContextRecovery?: () => boolean;
  now?: () => number;
  resultStore?: ContextResultStore;
  resultTextLimits?: Readonly<Record<string, number>>;
  getDynamicContext?: () => string | undefined | Promise<string | undefined>;
  shouldYieldAfterTurn?: () => boolean;
  hasHostQueuedMessages?: () => boolean;
  flushHostInputs?: () => Promise<void>;
  onUserMessage?: (
    text: string,
    images: AgentImage[],
    runId: string | null,
    inputId?: string,
  ) => void;
}

async function awaitContextValue<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let remove = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        const abort = () => reject(signal.reason ?? new Error('CONTEXT_PREPARATION_CANCELLED'));
        signal.addEventListener('abort', abort, { once: true });
        remove = () => signal.removeEventListener('abort', abort);
        if (signal.aborted) abort();
      }),
    ]);
  } finally {
    remove();
  }
}

function newRunId(): AgentRunId {
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function userMessage(text: string, images: AgentImage[] = []): AgentMessage {
  return {
    role: 'user',
    content:
      images.length > 0
        ? [{ type: 'text', text }, ...images.map((image) => ({ type: 'image' as const, ...image }))]
        : text,
    timestamp: Date.now(),
  };
}

/**
 * Miao's adapter around the native Miao `Agent`.
 *
 * Owns the original transcript, translates Miao events into Miao events, tracks a
 * Miao-level state machine, and exposes only the operations Miao needs
 * (prompt / abort / steer / followUp / waitForIdle).
 */
/** Share of the context window a bare provider rejection must reach before it is treated as overflow. */
const OPAQUE_REJECTION_PRESSURE = 0.7;

export class MiaoAgent {
  private readonly agent: Agent;
  private readonly events: MiaoAgentEventBus;
  private readonly toolInvocationAudits = new WeakMap<object, ToolCallAudit>();
  private readonly toolContextBindings = new WeakMap<object, RunBinding>();
  private readonly toolStartedAt = new Map<string, number>();
  private readonly now: () => number;
  private readonly unsubscribe: () => void;
  private readonly options: MiaoAgentOptions;
  private readonly contextManager?: ContextManager;
  private readonly contextService: ContextService;
  private baseSystemPrompt: string;
  private pendingContextRestore?: ContextServiceSnapshot;

  private readonly metrics = new ContextMetricsTracker();
  private modelConfig: MiaoModelConfig;
  private status: MiaoAgentStatus = 'idle';
  private activeTool?: string;
  private runId?: AgentRunId;
  private lastError?: MiaoAgentError;
  private usage: MiaoSessionUsage = emptySessionUsage();
  private currentRun: Promise<void> | null = null;
  private directToolController?: AbortController;
  private modelMaintenance = false;
  private activeInputTools = new Map<string, string>();
  /**
   * One correction per run, for the one problem that still needs one.
   *
   * A provider occasionally finishes a turn with `toolUse` status and no tool-call block at
   * all, which the loop reads as "no more work". That is the case the runtime
   * still corrects; see `recoverMalformedToolUse`.
   *
   * There was a second budget here, for "the model promised a file and never wrote one". It
   * was removed rather than tightened. It keyed on the *wording* of the turn, and wording
   * cannot tell a promise from a report: in one real session it fired on "the page offers to
   * **create** a campaign" and "the business **report** said …" — two unrelated words in one
   * long answer — and the model then spent a turn refuting a claim its own transcript
   * contradicted. False positives were not occasional there, they were the normal case for
   * any substantial answer, so the correction bought a round trip and taught the model to
   * append a disclaimer. The rule it was enforcing now lives in the system prompt, where it
   * is in context on every request instead of being inferred from the output.
   */
  private malformedToolUseRecoveryUsed = false;
  /**
   * A manual compact is running.
   *
   * Only guards a second manual compact arriving on top of the first. A run's own
   * transform can still overlap one — the standing summary is updated iteratively
   * and the "did it actually shrink" check protects the result, so the cost of that
   * is a wasted summarization call rather than a corrupted transcript.
   */
  private compacting = false;
  private automaticCompacting = false;
  private contextRecoveryAttempts = 0;

  constructor(options: MiaoAgentOptions) {
    if (
      options.contextService &&
      (options.contextManager || options.transformContext || options.contextOptions)
    )
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'Configure one ContextService or one legacy context adapter, not two preparation authorities.',
      );
    this.options = options;
    this.events = options.events;
    this.contextManager = options.contextManager;
    this.baseSystemPrompt = options.systemPrompt;
    this.contextService =
      options.contextService ??
      new ContextService({
        manager: options.contextManager,
        imageStore: options.resultStore,
        ...(!options.contextManager && options.transformContext
          ? { project: (messages, signal) => options.transformContext!([...messages], signal) }
          : {}),
        ...options.contextOptions,
        resultPolicy: (input) =>
          spillToolResult(
            input.result,
            input.toolName,
            options.resultStore,
            input.maxInlineTokens,
            options.resultTextLimits,
          ),
      });
    if (this.contextManager) {
      this.contextManager.onPruned = (info) => {
        this.metrics.mark(info.observations ? 'pruned' : 'image-placeholder');
        this.emit({
          type: 'context-pruned',
          at: this.now(),
          sessionId: this.sessionId,
          runId: this.runId ?? 'run_unknown',
          ...info,
        });
      };
      this.contextManager.onTransform = (info) => {
        if (info.compaction) this.automaticCompacting = false;
        if (info.compaction?.summaryUsage && isCountableUsage(info.compaction.summaryUsage))
          this.recordCompactionUsage(info.compaction.summaryUsage);
        this.reportContext(info);
      };
      this.contextManager.onCompactionStart = (operation) => {
        this.automaticCompacting = operation.reason !== 'manual';
        this.emit({
          type: 'context-compacting',
          pressure: operation.pressure,
          at: this.now(),
          sessionId: this.options.sessionId,
          runId: this.runId ?? 'run_unknown',
          operationId: operation.operationId,
          reason: operation.reason,
          ...(operation.instructionsHash ? { instructionsHash: operation.instructionsHash } : {}),
        });
      };
    }
    this.modelConfig = options.model;
    this.now = options.now ?? (() => Date.now());

    this.agent = createAgent({
      create: options.createAgent,
      sessionId: options.sessionId,
      systemPrompt: options.systemPrompt,
      model: options.nativeModel,
      tools: options.tools,
      streamFn: (model, context, streamOptions) => {
        return guardContextRequest(
          model,
          context,
          streamOptions ?? {},
          (current) => {
            this.metrics.begin(current, this.requestRoute(model));
            return options.streamFn!(model, current, streamOptions);
          },
          (current) =>
            this.contextService.measure(current, model, this.modelConfig.maxOutputTokens)
              .pressureTokens,
          (current) => {
            const prepared = this.contextService.lastPrepared;
            if (
              !prepared?.budget.requestTokenizer ||
              contextHash(prepared.model) !== contextHash(model) ||
              prepared.fingerprints.context !== contextHash(current)
            )
              return undefined;
            return prepared.budget.requestTokenizer.tokens;
          },
        );
      },
      onRequestStart: (model, context) => {
        this.metrics.begin(context, this.requestRoute(model));
        for (const message of context.messages) {
          if (message.role !== 'user') continue;
          const tagged = message as typeof message & {
            miaoInputId?: string;
            miaoOwnerAnswer?: import('../foundation/contracts/index').AgentOwnerAnswer;
          };
          if (tagged.miaoInputId && tagged.miaoOwnerAnswer?.kind === 'owner-answer') {
            try {
              options.onOwnerAnswerModelContext?.(
                tagged.miaoOwnerAnswer,
                tagged.miaoInputId,
                this.runId ?? null,
              );
            } catch {
              /* Diagnostics cannot block the model request. */
            }
          }
        }
      },
      authProvider: options.authProvider,
      toolExecution: options.toolExecution,
      toolResultAuthority: options.toolResultAuthority,
      thinkingLevel: options.model.thinkingLevel ?? 'off',
      getExecutionHistoryStart: () => this.contextService.getBoundaryIndex(),
      prepareRequest: async (input, signal) =>
        this.prepareRequest(
          input.messages,
          input.model,
          signal,
          false,
          input.thinkingLevel,
          input.tools,
        ),
      beforeToolCall: async (context, signal) => {
        const definition = context.context.tools?.find(
          (tool) => tool.name === context.toolCall.name,
        );
        const binding = structuredClone(
          this.contextService.lastPrepared?.binding ?? this.contextBinding(),
        );
        const audit: ToolCallAudit = {
          sessionId: options.sessionId,
          runId: this.runId,
          toolName: context.toolCall.name,
          toolCallId: context.toolCall.id,
          ...(definition ? { inputSchemaFingerprint: contextHash(definition.parameters) } : {}),
          ...(definition?.auditMetadata ? { plugin: definition.auditMetadata } : {}),
          ...(binding.generation !== undefined ? { processGeneration: binding.generation } : {}),
          args: context.args,
          phase: 'before',
        };
        this.toolInvocationAudits.set(context.toolCall, audit);
        this.toolContextBindings.set(context.toolCall, binding);
        const pluginDecision = await options.onPluginBeforeToolCall?.(context, signal);
        if (pluginDecision?.block) {
          audit.blocked = true;
          audit.rejectionCode = 'PLUGIN_GATE_BLOCKED';
          options.onBeforeToolCall?.(audit);
          return pluginDecision;
        }
        const decision = options.onBeforeToolCall?.(audit);
        if (decision?.block) {
          audit.blocked = true;
          return { block: true, reason: decision.reason ?? 'Blocked by Miao policy' };
        }
        return undefined;
      },
      afterToolCall: async (context, signal) => {
        let invocation = this.toolInvocationAudits.get(context.toolCall);
        this.toolInvocationAudits.delete(context.toolCall);
        const binding = this.toolContextBindings.get(context.toolCall) ?? this.contextBinding();
        this.toolContextBindings.delete(context.toolCall);
        if (!context.dispatched && !invocation?.blocked) {
          const definition = context.context.tools?.find(
            (tool) => tool.name === context.toolCall.name,
          );
          invocation ??= {
            sessionId: options.sessionId,
            runId: this.runId,
            toolName: context.toolCall.name,
            toolCallId: context.toolCall.id,
            args: context.args,
            phase: 'before',
            ...(definition ? { inputSchemaFingerprint: contextHash(definition.parameters) } : {}),
            ...(definition?.auditMetadata ? { plugin: definition.auditMetadata } : {}),
            ...(binding.generation !== undefined ? { processGeneration: binding.generation } : {}),
          };
          invocation.blocked = true;
          invocation.rejectionCode = 'TOOL_PRE_DISPATCH_REJECTED';
          options.onBeforeToolCall?.(invocation);
        }
        const normalized = context.retainedResult ?? context.result;
        let readOnlyPluginCall = false;
        if (invocation?.plugin && invocation.plugin.effectClass !== 'read') {
          try {
            readOnlyPluginCall = this.options.isReadOnlyPluginCall?.(invocation) === true;
          } catch {
            readOnlyPluginCall = false;
          }
        }
        const uncertainPluginEffect = Boolean(
          invocation?.plugin &&
          invocation.plugin.effectClass !== 'read' &&
          !readOnlyPluginCall &&
          !invocation.blocked &&
          !context.retainedResult,
        );
        const modelResult = uncertainPluginEffect
          ? {
              ...normalized,
              content: [
                ...(Array.isArray(normalized?.content) ? normalized.content : []),
                {
                  type: 'text' as const,
                  text: 'This tool was dispatched, but its effect is unknown. Inspect the authoritative state before attempting another write.',
                },
              ],
            }
          : normalized;
        const nativeReceipt =
          context.retainedResult &&
          (context.retainedResult.details as { receipt?: { status?: string } } | undefined)
            ?.receipt;
        const resultStatus = uncertainPluginEffect
          ? 'unknown'
          : nativeReceipt?.status &&
              ['returned', 'failed', 'partial', 'unknown', 'pending'].includes(nativeReceipt.status)
            ? (nativeReceipt.status as ReturnType<typeof toolResultStatus>)
            : toolResultStatus(normalized, context.isError);
        const isError = context.isError || !['returned', 'pending'].includes(resultStatus);
        options.onAfterToolCall?.({
          sessionId: options.sessionId,
          runId: invocation?.runId ?? this.runId,
          toolName: context.toolCall.name,
          toolCallId: context.toolCall.id,
          ...(invocation?.plugin ? { plugin: invocation.plugin } : {}),
          ...(invocation?.processGeneration !== undefined
            ? { processGeneration: invocation.processGeneration }
            : {}),
          ...(invocation?.blocked ? { blocked: true } : {}),
          receiptVerified: Boolean(context.retainedResult),
          signalAborted: Boolean(signal?.aborted),
          args: context.args,
          phase: 'after',
          result: normalized,
          isError,
          resultStatus,
        });
        let spilled: typeof normalized | undefined;
        try {
          spilled = await this.contextService.projectToolResult({
            binding,
            result: modelResult,
            toolName: context.toolCall.name,
            signal,
            maxInlineTokens: Math.max(
              256,
              Math.min(8192, Math.floor((this.getContextWindow() ?? 131072) * 0.04)),
            ),
          });
        } catch {
          /* Projection cancellation/failure cannot erase the completed operation or its receipt. */
        }
        return { ...modelResult, ...spilled, isError };
      },
      // Load-bearing, and not a redundant re-read of state the loop already has.
      //
      // The loop takes its tool list from a context snapshot built **once per run**, not
      // per turn: `Agent.createContextSnapshot()` does `tools: this._state.tools.slice()`
      // and is called only on the way into `runAgentLoop`. So a `setTools()` after the
      // run has started is invisible to the loop's own tool lookup, which reads
      // `currentContext.tools`. This hook is the only way to hand it the new list.
      //
      // That matters because a live policy change swaps the session's tools
      // mid-conversation (`AgentManager.refreshSessionTools`), and a tool the model
      // can see in its `tools` array but the loop cannot find is a tool call that
      // fails with "unknown tool".
      prepareNextTurnWithContext: async (context) => ({
        context: {
          ...context.context,
          tools: this.agent.state.tools.slice(),
          systemPrompt: this.agent.state.systemPrompt,
        },
      }),
      // Corrections ride here rather than on the `turn_end` event. See the hook.
      shouldStopAfterTurn: (context, signal) => this.shouldStopAfterTurn(context, signal),
      retryAfterError: (context, signal) => this.retryAfterContextOverflow(context, signal),
      retryAfterLength: (context, signal) => this.retryAfterLength(context, signal),
    });

    this.unsubscribe = this.agent.subscribe(async (event, signal) => {
      await options.onAgentEvent?.(event, signal);
      this.onPiEvent(event, signal);
    });
  }

  get sessionId(): AgentSessionId {
    return this.options.sessionId;
  }

  get workspaceId(): string {
    return this.options.workspaceId;
  }

  isRunning(): boolean {
    return this.status === 'thinking' || this.status === 'tool' || this.status === 'aborting';
  }

  /** Error and UI status can precede the actual stream settlement. */
  hasActiveExecution(): boolean {
    return (
      this.modelMaintenance ||
      this.isRunning() ||
      this.agent.state.isStreaming ||
      Boolean(this.directToolController)
    );
  }

  /** Prevent new work while a model selection is committed and applied. */
  acquireModelMaintenance(): () => void {
    if (this.modelMaintenance || this.hasActiveExecution())
      throw Object.assign(new Error('The Session is busy.'), { code: 'AGENT_BUSY' });
    this.modelMaintenance = true;
    return () => {
      this.modelMaintenance = false;
    };
  }

  getState(): MiaoAgentState {
    return {
      sessionId: this.options.sessionId,
      status: this.status,
      model: this.modelConfig,
      activeTool: this.activeTool,
      runId: this.runId,
      error: this.lastError,
      usage: this.usage,
      context: this.contextService.getState(),
      updatedAt: this.now(),
    };
  }

  /** Exact tool names the loop receives in its next run context. */
  getToolNames(): string[] {
    return this.agent.state.tools.map((tool) => tool.name).sort();
  }

  async prompt(
    text: string,
    images: AgentImage[] = [],
    input?: {
      delivery: string;
      inputId: string;
      source?: import('../foundation/contracts/index').AgentMessageSource;
      sender?: import('../foundation/contracts/index').AgentInputSender;
      ownerAnswer?: import('../foundation/contracts/index').AgentOwnerAnswer;
    },
  ): Promise<void> {
    this.startPrompt(() =>
      input
        ? this.agent.prompt(
            Object.assign(userMessage(text, images), {
              miaoInputId: input.inputId,
              miaoInputDelivery: input.delivery,
              miaoInputSource: input.source,
              ...(input.sender ? { miaoInputSender: input.sender } : {}),
              ...(input.ownerAnswer ? { miaoOwnerAnswer: input.ownerAnswer } : {}),
            }),
          )
        : this.agent.prompt(
            text,
            images.map((image) => ({ type: 'image' as const, ...image })),
          ),
    );
  }

  /** Deliver queued messages as distinct inputs in one model run, retaining each sender. */
  async promptBatch(
    messages: readonly Pick<
      AgentQueuedInput,
      'id' | 'text' | 'images' | 'source' | 'sender' | 'ownerAnswer'
    >[],
    delivery: 'prompt' | 'queue' | 'steer' | 'interrupt',
  ): Promise<void> {
    if (messages.length < 1 || messages.length > AGENT_INPUT_LIMITS.batch)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        `An input batch must contain between 1 and ${AGENT_INPUT_LIMITS.batch} messages.`,
      );
    this.startPrompt(() =>
      this.agent.prompt(
        messages.map((message) =>
          Object.assign(userMessage(message.text, message.images), {
            miaoInputId: message.id,
            miaoInputDelivery: delivery,
            miaoInputSource: message.source,
            ...(message.sender ? { miaoInputSender: message.sender } : {}),
            ...(message.ownerAnswer ? { miaoOwnerAnswer: message.ownerAnswer } : {}),
          }),
        ),
      ),
    );
  }

  private startPrompt(prompt: () => Promise<void>): void {
    // Refuse overlap before changing the live run's identity, status or attribution.
    if (this.modelMaintenance || this.agent.state.isStreaming)
      throw Object.assign(new Error('AGENT_BUSY'), { code: 'AGENT_BUSY' });
    this.lastError = undefined;
    this.contextRecoveryAttempts = 0;
    this.runId = newRunId();
    this.malformedToolUseRecoveryUsed = false;
    this.setStatus('thinking');
    try {
      this.currentRun = prompt().catch((error) => {
        if (this.status !== 'error') this.fail(classifyAgentError(error));
      });
      // Events stream to subscribers while the provider runs.
    } catch (error) {
      this.fail(classifyAgentError(error));
    }
  }

  /** Backend developer entry: invoke an installed, policy-bound tool without any model turn. */
  executeDeveloperTool(
    name: string,
    args: unknown,
    beforeExecution?: () => void,
  ): Promise<Awaited<ReturnType<AgentTool['execute']>>> {
    return this.executeDirectAction(name, args, {
      kind: 'developer-tool',
      busyCode: 'DEV_TOOL_AGENT_BUSY',
      unavailableCode: 'DEV_TOOL_UNAVAILABLE',
      parse: (result) => result,
      beforeExecution,
    });
  }

  /** Shared lifecycle for direct execution; the runtime owns access to the developer entry. */
  private executeDirectAction<T>(
    name: string,
    input: unknown,
    options: {
      kind: 'developer-tool';
      busyCode: string;
      unavailableCode: string;
      beforeExecution?: () => void;
      parse(result: Awaited<ReturnType<AgentTool['execute']>>): T;
      terminalError?(result: T): MiaoAgentError | undefined;
    },
  ): Promise<T> {
    if (this.modelMaintenance || this.hasActiveExecution()) throw new Error(options.busyCode);
    const tool = this.agent.state.tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(options.unavailableCode);
    // Use the current installed schema, as at the model invocation boundary; never bypass argument validation for CLI.
    const args = validateToolArguments(tool, {
      type: 'toolCall',
      id: 'direct-tool-validation',
      name: tool.name,
      arguments: input as Record<string, unknown>,
    });
    // Only a valid invocation may create its Host task; invalid arguments leave no queued task.
    options.beforeExecution?.();
    const runId = newRunId();
    const toolCallId = `${runId}:${options.kind}`;
    this.runId = runId;
    this.lastError = undefined;
    const controller = new AbortController();
    this.directToolController = controller;
    this.setStatus('tool');
    const base = { sessionId: this.sessionId, runId };
    const startedAt = this.now();
    this.emit({ type: 'agent-started', ...base, at: startedAt });
    const audit: ToolCallAudit = {
      ...base,
      toolName: tool.name,
      toolCallId,
      args,
      phase: 'before',
      inputSchemaFingerprint: contextHash(tool.parameters),
    };
    const execution = (async () => {
      let invoked = false;
      let audited = false;
      try {
        const decision = this.options.onBeforeToolCall?.(audit);
        if (decision?.block) throw new Error(decision.reason ?? 'TOOL_EXECUTION_BLOCKED');
        if (controller.signal.aborted)
          throw { code: 'ABORTED', message: 'Tool execution cancelled.' };
        invoked = true;
        this.activeTool = tool.name;
        this.activeInputTools.set(toolCallId, tool.name);
        this.emitState();
        this.emit({
          type: 'tool-started',
          ...base,
          at: this.now(),
          toolName: tool.name,
          toolCallId,
          args,
        });
        const rawResult = await tool.execute(toolCallId, args, controller.signal);
        const normalizedResult = rawResult;
        const result = options.parse(normalizedResult);
        if (controller.signal.aborted)
          throw { code: 'ABORTED', message: 'Tool execution cancelled.' };
        audited = true;
        const resultStatus = toolResultStatus(normalizedResult);
        this.options.onAfterToolCall?.({
          ...audit,
          phase: 'after',
          isError: !['returned', 'pending'].includes(resultStatus),
          resultStatus,
          result,
        });
        if (['returned', 'pending'].includes(resultStatus))
          this.emit({
            type: 'tool-completed',
            ...base,
            at: this.now(),
            toolName: tool.name,
            toolCallId,
            result,
            durationMs: Math.max(0, this.now() - startedAt),
          });
        else
          this.emit({
            type: 'tool-failed',
            ...base,
            at: this.now(),
            toolName: tool.name,
            toolCallId,
            error: {
              ...classifyAgentError(
                new Error(
                  `Tool result: ${resultStatus}. Inspect the returned evidence before continuing.`,
                ),
              ),
              details: {
                resultStatus: operationResultStatus(normalizedResult, tool.name) ?? resultStatus,
              },
            },
            durationMs: Math.max(0, this.now() - startedAt),
          });
        const terminalError = options.terminalError?.(result);
        if (terminalError) this.fail(terminalError);
        return result;
      } catch (error) {
        const failure = classifyAgentError(error);
        if (invoked) {
          if (!audited) this.options.onAfterToolCall?.({ ...audit, phase: 'after', isError: true });
          this.emit({
            type: 'tool-failed',
            ...base,
            at: this.now(),
            toolName: tool.name,
            toolCallId,
            error: failure,
            durationMs: Math.max(0, this.now() - startedAt),
          });
        }
        this.fail(failure);
        throw error;
      } finally {
        this.activeInputTools.delete(toolCallId);
        this.activeTool = undefined;
        this.directToolController = undefined;
        if (this.status !== 'error') this.setStatus('idle');
        this.emit({ type: 'agent-idle', ...base, at: this.now(), state: this.getState() });
      }
    })();
    this.currentRun = execution.then(
      () => undefined,
      () => undefined,
    );
    return execution;
  }

  abort(): void {
    if (!this.isRunning()) return;
    this.setStatus('aborting');
    this.directToolController?.abort();
    this.clearInputs();
    this.agent.abort();
  }

  inputStatus() {
    return {
      running: this.isRunning(),
      compacting: this.automaticCompacting,
      writeInFlight: [...this.activeInputTools.values()].some((tool) => {
        return !['file_read', 'context_result_read'].includes(tool);
      }),
      runId: this.runId ?? null,
    };
  }
  clearInputs() {
    this.agent.clearSteeringQueue();
    this.agent.clearFollowUpQueue();
  }
  takePendingSteer(inputId: string): boolean {
    return this.agent.takePendingSteer(
      (message) => 'miaoInputId' in message && message.miaoInputId === inputId,
    );
  }
  replaceSteers(
    messages: Array<{
      id?: string;
      text: string;
      images: AgentImage[];
      source?: import('../foundation/contracts/index').AgentMessageSource;
      sender?: import('../foundation/contracts/index').AgentInputSender;
      ownerAnswer?: import('../foundation/contracts/index').AgentOwnerAnswer;
    }>,
  ) {
    this.agent.clearSteeringQueue();
    for (const message of messages)
      this.steer(
        message.text,
        message.images,
        message.id,
        message.source,
        message.sender,
        message.ownerAnswer,
      );
  }
  steer(
    text: string,
    images: AgentImage[] = [],
    inputId?: string,
    source?: import('../foundation/contracts/index').AgentMessageSource,
    sender?: import('../foundation/contracts/index').AgentInputSender,
    ownerAnswer?: import('../foundation/contracts/index').AgentOwnerAnswer,
  ): void {
    if (this.directToolController && !inputId)
      throw new Error('工具执行中，先停止执行再交代新任务。');
    this.agent.steer({
      ...userMessage(text, images),
      ...(inputId
        ? {
            miaoInputId: inputId,
            miaoInputDelivery: 'steer',
            miaoInputSource: source,
            ...(sender ? { miaoInputSender: sender } : {}),
            ...(ownerAnswer ? { miaoOwnerAnswer: ownerAnswer } : {}),
          }
        : {}),
    });
  }

  followUp(text: string): void {
    if (this.directToolController) throw new Error('工具执行中，等待本轮结束后再交代新任务。');
    this.agent.followUp(userMessage(text));
  }

  hasQueuedMessages(): boolean {
    return this.agent.hasQueuedMessages() || Boolean(this.options.hasHostQueuedMessages?.());
  }

  async waitForCurrentRun(): Promise<void> {
    await this.currentRun;
    await this.agent.waitForIdle();
    // A failed run stays failed. Forcing `idle` here would report a provider
    // error as a normal, quiet finish to anyone who waited for the run.
    if (this.status !== 'error') this.setStatus('idle');
  }

  async waitForIdle(): Promise<void> {
    for (;;) {
      await this.waitForCurrentRun();
      await this.options.flushHostInputs?.();
      // A serialized end-of-run callback may have started the next host-queued
      // prompt while we were waiting. Include that run in this wait as the previous implementation did
      // for its former in-memory follow-up queue.
      if (!this.isRunning()) return;
    }
  }

  /** Hot-swap the model for subsequent turns. */
  setModel(model: MiaoModelConfig, nativeModel: Model<Api>): void {
    this.modelConfig = model;
    this.agent.state.model = nativeModel;
    this.agent.state.thinkingLevel = (model.thinkingLevel ?? 'off') as PiThinkingLevel;
    this.emitState();
  }

  /** Input support of the model currently bound to the loop, including during a run. */
  acceptsImages(): boolean {
    return this.agent.state.model.input.includes('image');
  }

  refreshToolExecutors(tools: AgentTool[]): void {
    const latest = new Map(tools.map((tool) => [tool.name, tool]));
    for (const tool of this.agent.state.tools) {
      const updated = latest.get(tool.name);
      if (updated) {
        tool.execute = updated.execute;
        tool.executionMode = updated.executionMode;
        tool.subtools = updated.subtools;
        tool.executionResource = updated.executionResource;
        tool.prepareArguments = updated.prepareArguments;
        tool.replay = updated.replay;
        tool.auditMetadata = updated.auditMetadata;
      }
    }
  }

  setTools(tools: AgentTool[]): void {
    this.agent.state.tools = tools;
  }

  /**
   * Replace the system prompt for subsequent turns.
   *
   * The prompt states which tools this session has, so it is only true for as long as the
   * tool set is. Recomputing it alongside `setTools` is what stops the two disagreeing —
   * and a model reading a description of a session it is not in will offer capabilities it
   * does not have, which is exactly the claim the inventory exists to prevent.
   *
   * No state is emitted: unlike the model or the thinking level, the prompt is not part of
   * what the UI shows.
   */
  setSystemPrompt(prompt: string): void {
    this.baseSystemPrompt = prompt;
    this.agent.state.systemPrompt = prompt;
  }

  /**
   * The prompt this session sends with each request.
   *
   * Readable because it is the session's own configuration and the thing a caller has to be
   * able to check: it states which tools exist, so "does this session still describe itself
   * correctly after a model switch" is a question with an answer, and one worth asking.
   */
  getSystemPrompt(): string {
    return this.agent.state.systemPrompt;
  }

  setThinkingLevel(level: NonNullable<MiaoModelConfig['thinkingLevel']>): void {
    this.modelConfig = { ...this.modelConfig, thinkingLevel: level };
    this.agent.state.thinkingLevel = level as PiThinkingLevel;
    this.emitState();
  }

  /**
   * Fold the transcript into a summary now, not on the next request.
   *
   * Running the transform here is what makes the command observable. Marking the
   * next request and returning would leave the user with nothing to see until they
   * sent something — which is the opposite of what asking for a compact means. The
   * change it makes is real as soon as this returns: the standing summary is what
   * every later request is projected from. The projection itself is discarded,
   * since it is recomputed from that summary anyway.
   *
   * A no-op without a context manager — the same configuration in which nothing
   * compacts on its own.
   */
  async compactNow(
    instructions?: string,
  ): Promise<import('../contracts/context').CompactionMarker | undefined> {
    if (!this.contextManager)
      throw new AgentRuntimeAdmissionError('INVALID_COMMAND', 'CONTEXT_COMPACTION_UNAVAILABLE');
    if (this.isRunning() || this.compacting)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'AGENT_BUSY: Wait for the current turn before compacting.',
      );
    if (
      instructions !== undefined &&
      (typeof instructions !== 'string' || instructions.length > 4000)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'Compact focus instructions must be at most 4000 characters.',
      );
    this.compacting = true;
    try {
      const compact: PendingCompactionRequest = {
        reason: 'manual',
        ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
      };
      const prepared = await this.prepareRequest(
        this.getMessages(),
        this.agent.state.model,
        undefined,
        true,
        undefined,
        this.agent.state.tools,
        compact,
      );
      return prepared.snapshot.projection?.state.lastCompaction;
    } finally {
      this.compacting = false;
    }
  }

  getMessages(): AgentMessage[] {
    return this.agent.state.messages;
  }
  getRemotePiModel(): Model<Api> {
    return this.agent.state.model as Model<Api>;
  }
  getRemoteSystemPrompt(): string {
    return this.agent.state.systemPrompt;
  }
  getRemoteTools(): AgentTool[] {
    return this.agent.state.tools;
  }

  /** Main Host tool binding; policy and after-call hooks cross the executor hook channel separately. */
  async executeRemoteTool(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const tool = this.agent.state.tools.find((candidate) => candidate.name === toolName);
    if (!tool)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'TOOL_UNAVAILABLE: The tool is no longer offered to this session.',
      );
    return tool.execute(toolCallId, args as never, signal);
  }
  getActiveToolCallId(): string | undefined {
    return this.activeInputTools.size === 1 ? this.activeInputTools.keys().next().value : undefined;
  }
  getContextProjection() {
    return (
      this.contextService.snapshot ??
      this.pendingContextRestore ??
      this.contextManager?.snapshot(this.getMessages())
    );
  }
  /** Versioned service snapshots are verified against asynchronously adopted sources before model dispatch. */
  restoreContextProjection(value: unknown): boolean {
    if (
      value &&
      typeof value === 'object' &&
      (value as { schema?: unknown }).schema === 'miao.context.prepared/1'
    ) {
      const snapshot = value as ContextServiceSnapshot;
      const { integrityHash, ...payload } = snapshot;
      if (
        integrityHash !== contextHash(payload) ||
        !Number.isInteger(snapshot.transcriptCount) ||
        snapshot.transcriptCount < 0 ||
        snapshot.transcriptCount > this.getMessages().length ||
        snapshot.transcriptHash !==
          transcriptHash(this.getMessages().slice(0, snapshot.transcriptCount))
      )
        return false;
      this.pendingContextRestore = structuredClone(snapshot);
      return true;
    }
    return this.contextManager?.restore(value, this.getMessages()) ?? false;
  }
  getPreparedContext(): PreparedContext | undefined {
    return this.contextService.lastPrepared;
  }

  private contextBinding(): RunBinding {
    return (
      this.options.getContextBinding?.() ?? {
        workspaceId: this.workspaceId,
        sessionId: this.sessionId,
        agentId: null,
      }
    );
  }
  private async prepareRequest(
    messages: readonly AgentMessage[],
    model: Model<Api>,
    signal?: AbortSignal,
    forceCompact = false,
    thinkingLevel?: PiThinkingLevel,
    authorizedTools: readonly AgentTool[] = this.agent.state.tools,
    compact?: PendingCompactionRequest,
  ): Promise<PreparedContext> {
    await retainMessageImages(messages, this.options.resultStore);
    model = structuredClone(model);
    const tools = [...authorizedTools];
    const systemPrompt = this.baseSystemPrompt;
    const selectedRoute =
      this.modelConfig.providerId === model.provider && this.modelConfig.modelId === model.id;
    const configuredOutput = selectedRoute
      ? (this.modelConfig.maxOutputTokens ?? model.maxTokens)
      : model.maxTokens;
    const selectedThinkingLevel =
      thinkingLevel ?? (selectedRoute ? this.modelConfig.thinkingLevel : undefined) ?? 'off';
    const selectedPolicy = this.options.getContextPolicy?.() ?? this.options.contextOptions?.policy;
    const policy = selectedPolicy ? structuredClone(selectedPolicy) : undefined;
    const controller = signal ?? new AbortController().signal;
    controller.throwIfAborted();
    const binding = structuredClone(this.contextBinding());
    const providerBinding = Object.freeze(structuredClone(binding));
    const providerModel = toContextModelDescriptor(model);
    Object.freeze(providerModel.input);
    Object.freeze(providerModel);
    const contributions = [
      ...structuredClone(
        await awaitContextValue(
          Promise.resolve(
            this.options.getContextContributions?.({
              binding: providerBinding,
              model: providerModel,
              signal: controller,
            }) ?? [],
          ),
          controller,
        ),
      ),
    ];
    if (this.options.getDynamicContext) {
      const dynamic = await awaitContextValue(
        Promise.resolve(this.options.getDynamicContext()),
        controller,
      );
      controller.throwIfAborted();
      contributions.push({
        id: 'host:dynamic-context',
        kind: 'messages',
        messages: dynamic ? [{ role: 'user', content: dynamic, timestamp: 0 }] : [],
        source: { id: 'host:dynamic-context', version: 1, trust: 'untrusted' },
      });
    }
    const restore = this.pendingContextRestore;
    const input = {
      binding,
      model,
      transcript: messages,
      systemPrompt,
      tools,
      contributions,
      ...(policy ? { policy } : {}),
      maxOutputTokens: configuredOutput,
      thinkingLevel: selectedThinkingLevel,
      signal: controller,
      forceCompact,
      ...(compact ? { compact } : {}),
    };
    try {
      let prepared: PreparedContext;
      if (restore?.ownerHash) {
        const ownerHash = contextHash({
          workspaceId: binding.workspaceId,
          agentId: binding.agentId,
          sessionId: binding.sessionId,
        });
        if (restore.ownerHash !== ownerHash)
          throw new ContextPreparationError(
            'CONTEXT_RESTORE_OWNER_MISMATCH',
            'The stored Context belongs to another Agent conversation.',
          );
        try {
          prepared = await this.contextService.adoptProjection(restore, input);
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (
            code !== 'CONTEXT_RESTORE_IDENTITY_MISMATCH' &&
            code !== 'CONTEXT_POLICY_IDENTITY_REQUIRED'
          )
            throw error;
          // Incompatible model/content/policy invalidates a projection, never its raw transcript.
          prepared = await this.contextService.prepare(input);
        }
      } else prepared = await this.contextService.prepare(input);
      this.pendingContextRestore = undefined;
      return prepared;
    } finally {
      this.automaticCompacting = false;
    }
  }

  getUsage(): MiaoSessionUsage {
    return this.usage;
  }

  /**
   * Re-attach a persisted conversation.
   *
   * Compaction only ever rewrites the projection, so the stored transcript is
   * the full history and can be handed straight back to the loop.
   */
  restore(
    messages: AgentMessage[],
    usage?: MiaoSessionUsage,
    terminalError?: AgentTranscriptTerminalError,
  ): void {
    this.metrics.reset();
    this.agent.state.messages = [...messages];
    this.usage = usage ?? emptySessionUsage();
    const safeTerminalError = canonicalizeAgentTerminalError(terminalError);
    this.lastError = safeTerminalError ? safeAgentError(safeTerminalError.code) : undefined;
    this.runId = safeTerminalError?.runId;
    this.activeTool = undefined;
    // A restored terminal failure remains visible, but it is never a running task.
    this.status = safeTerminalError ? 'error' : 'idle';
  }

  /** Keep the visible transcript while starting the next provider request fresh. */
  startContextAt(messageIndex: number): void {
    this.pendingContextRestore = undefined;
    this.contextService.startAt(messageIndex);
  }

  resetContextForDebug(): () => void {
    if (this.isRunning() || this.compacting)
      throw new Error('AGENT_BUSY: 请先停止工作或等待压缩完成');
    const previous = this.getContextProjection(),
      usage = this.usage;
    this.startContextAt(this.getMessages().length);
    this.metrics.reset();
    this.usage = { ...this.usage, contextTokens: 0, lastTurn: undefined };
    return () => {
      this.startContextAt(
        previous
          ? 'startIndex' in previous
            ? previous.startIndex
            : (previous.projection?.startIndex ?? 0)
          : 0,
      );
      if (previous) this.restoreContextProjection(previous);
      this.usage = usage;
    };
  }

  /** The model's context window, read live so a model swap is picked up. */
  getMaxOutputTokens(): number {
    return this.modelConfig.maxOutputTokens ?? this.agent.state.model.maxTokens ?? 0;
  }

  getRequestOverheadTokens(): number {
    return (
      this.contextService.getRequestOverheadTokens() ??
      estimateTextTokens(
        this.baseSystemPrompt +
          JSON.stringify(
            this.agent.state.tools.map(({ name, description, parameters }) => ({
              name,
              description,
              parameters,
            })),
          ),
      )
    );
  }

  private requestRoute(model: Model<Api>) {
    return {
      providerId: model.provider,
      modelId: model.id,
      api: model.api,
      maxTokens: requestOutputBudget(
        model.contextWindow,
        this.modelConfig.maxOutputTokens ?? model.maxTokens,
      ),
      reasoning: this.modelConfig.thinkingLevel ?? 'off',
    };
  }
  getRequestPressureTokens(messages: readonly AgentMessage[]): number {
    return (
      this.contextService.getProjectedPressureTokens(messages) ??
      this.contextService.measure(
        this.getRequestContext(messages),
        this.agent.state.model,
        this.modelConfig.maxOutputTokens,
      ).pressureTokens
    );
  }

  getRequestContext(messages: readonly AgentMessage[]): import('../model/native/index').Context {
    return (
      this.contextService.getProjectionContext(messages) ?? {
        systemPrompt: this.baseSystemPrompt,
        tools: this.agent.state.tools,
        messages: convertToLlm([...messages]),
      }
    );
  }

  getContextWindow(): number | undefined {
    return (this.agent.state.model as { contextWindow?: number } | undefined)?.contextWindow;
  }

  reset(): void {
    this.agent.reset();
    this.metrics.reset();
    this.toolStartedAt.clear();
    this.runId = undefined;
    this.lastError = undefined;
    this.usage = emptySessionUsage();
    this.pendingContextRestore = undefined;
    this.contextService.reset();
    this.setStatus('idle');
  }

  dispose(): void {
    this.directToolController?.abort();
    this.contextService.reset();
    this.unsubscribe();
  }

  private onPiEvent(event: AgentEvent, signal?: AbortSignal): void {
    // Accounting runs before translation so `message-completed` can carry the
    // turn's cost and the state it triggers already includes it.
    const turnUsage = this.readTurnUsage(event);
    if (turnUsage) this.accrue(turnUsage);
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const message = event.message as AssistantMessage;
      this.contextService.observeUsage(
        message.usage ? toMiaoUsage(message.usage) : emptyUsage(),
        message,
      );
      const metrics = this.metrics.complete(
        message.usage ? toMiaoUsage(message.usage) : emptyUsage(),
        message,
        this.modelConfig.providerId,
        this.modelConfig.modelId,
      );
      if (metrics)
        this.emit({
          type: 'context-metrics',
          at: this.now(),
          sessionId: this.sessionId,
          runId: this.runId ?? 'run_unknown',
          ...metrics,
        });
    }

    if (event.type === 'message_start' && event.message.role === 'user') {
      const content = event.message.content;
      const text =
        typeof content === 'string'
          ? content
          : content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('');
      const images: AgentImage[] =
        typeof content === 'string'
          ? []
          : content
              .filter((part) => part.type === 'image')
              .map((part) => ({
                data: part.data,
                mimeType: part.mimeType as AgentImage['mimeType'],
              }));
      this.options.onUserMessage?.(text, images, this.runId ?? null, inputTags(event.message).id);
    }
    if (event.type === 'tool_execution_start')
      this.activeInputTools.set(event.toolCallId, event.toolName);
    if (event.type === 'tool_execution_end') this.activeInputTools.delete(event.toolCallId);
    this.trackStatus(event);

    const ctx = {
      sessionId: this.options.sessionId,
      runId: this.runId ?? 'run_unknown',
      now: this.now,
      toolStartedAt: this.toolStartedAt,
    };
    for (const adaptedEvent of adaptAgentEvent(event, ctx)) {
      if (adaptedEvent.type === 'agent-failed') continue;
      this.emit(
        turnUsage && adaptedEvent.type === 'message-completed'
          ? { ...adaptedEvent, usage: turnUsage }
          : adaptedEvent,
      );
    }

    if (event.type === 'agent_end') {
      this.activeTool = undefined;
      // Only the run's final outcome can settle its Task/Execution. A persisted
      // assistant attempt (overflow or length) may still recover in this run.
      const last = event.messages[event.messages.length - 1];
      const error =
        event.error ??
        (this.agent.state.errorMessage
          ? classifyAgentError(this.agent.state.errorMessage)
          : last?.role === 'assistant' && !signal?.aborted
            ? terminalResponseError(last)
            : undefined);
      if (error && this.status !== 'error') this.fail(error);
      if (this.status !== 'error') this.setStatus('idle');
      this.emit({
        type: 'agent-idle',
        at: this.now(),
        sessionId: this.options.sessionId,
        runId: this.runId,
        state: this.getState(),
      });
    }
  }

  /**
   * The moment the loop is about to stop, which is where a correction belongs.
   *
   * Both corrections below used to run off the `turn_end` event. That worked by
   * inference — a turn with no tool results is in practice the last one — but a
   * fact about the shape of an event standing in for a fact about the loop is
   * exactly the kind of thing that breaks quietly. The loop asks this question directly,
   * after `turn_end` has been emitted and **before the follow-up queue is polled**,
   * so a correction queued here is guaranteed to run. It also cannot fire mid-turn.
   *
   * The Host may yield after a tool turn (durable child waiting). Otherwise this
   * queues bounded corrections without stopping the loop.
   */
  private async shouldStopAfterTurn(
    context: ShouldStopAfterTurnContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.contextManager && context.message.stopReason !== 'length' && !signal?.aborted) {
      try {
        await this.prepareRequest(
          this.getMessages(),
          context.model,
          signal,
          false,
          context.thinkingLevel as PiThinkingLevel,
          this.agent.state.tools,
        );
      } catch (error) {
        // This is speculative preparation. Do not fail a reply already delivered
        // just because the next request needs more room; actual admission still checks it.
        if (classifyAgentError(error).code !== 'CONTEXT_TOO_LARGE') throw error;
      }
    }
    if (this.options.shouldYieldAfterTurn?.()) return true;
    // Tool results mean the loop is continuing under its own steam.
    if (context.toolResults.length > 0) return false;

    // A turn that ended with no tool call and no results is where a correction can land.
    this.recoverMalformedToolUse(context.message);
    return false;
  }

  private retryAfterContextOverflow(
    context: ShouldStopAfterTurnContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const message = context.message;
    if (
      message.stopReason !== 'error' ||
      message.content.length > 0 ||
      message.content.some((part) => part.type === 'toolCall')
    )
      return Promise.resolve(false);
    const code = classifyAgentError(new Error(message.errorMessage ?? '')).code;
    // Some gateways refuse an over-long request with a bare 400 that never mentions the context.
    // That is only worth a compaction when the context really is close to the window.
    if (code === 'PROVIDER_REQUEST_REJECTED')
      return this.retryCompactedContext('overflow', context, signal, OPAQUE_REJECTION_PRESSURE);
    if (code !== 'CONTEXT_TOO_LARGE') return Promise.resolve(false);
    return this.retryCompactedContext('overflow', context, signal);
  }

  private retryAfterLength(
    context: ShouldStopAfterTurnContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (
      context.message.stopReason !== 'length' ||
      context.message.content.some((part) => part.type === 'toolCall')
    )
      return Promise.resolve(false);
    return this.retryCompactedContext('length', context, signal);
  }

  private async retryCompactedContext(
    reason: 'overflow' | 'length',
    context: ShouldStopAfterTurnContext,
    signal?: AbortSignal,
    /** Give up unless the request used at least this fraction of the model's context window. */
    minPressure?: number,
  ): Promise<boolean> {
    if (
      !this.contextManager ||
      this.contextRecoveryAttempts >= 1 ||
      signal?.aborted ||
      this.hasQueuedMessages()
    )
      return false;
    const previous = this.contextService.lastPrepared;
    const sameRoute =
      previous?.model.provider === context.model.provider &&
      previous.model.id === context.model.id &&
      previous.model.api === context.model.api;
    const requestContext = this.contextService.getProjectionContext(context.context.messages) ?? {
      systemPrompt: context.context.systemPrompt,
      tools: context.context.tools,
      messages: convertToLlm([...context.context.messages]),
    };
    const before = sameRoute
      ? previous.budget.pressureTokens
      : this.contextService.measure(
          requestContext,
          context.model,
          context.maxOutputTokens,
          context.thinkingLevel,
        ).pressureTokens;
    if (minPressure !== undefined && !(before >= context.model.contextWindow * minPressure))
      return false;
    try {
      if (this.options.canRetryContextRecovery?.() === false) return false;
      await this.options.beforeContextRetry?.();
      const compact: PendingCompactionRequest = { reason };
      const prepared = await this.prepareRequest(
        this.getMessages(),
        context.model,
        signal,
        true,
        context.thinkingLevel as PiThinkingLevel,
        this.agent.state.tools,
        compact,
      );
      if (
        signal?.aborted ||
        this.hasQueuedMessages() ||
        this.options.canRetryContextRecovery?.() === false ||
        this.contextManager.getState().lastCompaction?.outcome !== 'compacted' ||
        !(prepared.budget.pressureTokens < before)
      )
        return false;
      this.contextRecoveryAttempts++;
      this.lastError = undefined;
      this.setStatus('thinking');
      return true;
    } catch {
      // The failed assistant attempt remains persisted; an unsuccessful repair is never retried.
      return false;
    }
  }

  /**
   * Some providers occasionally finish a turn with `toolUse` while returning no
   * tool-call block at all. The loop treats that as "no more work";
   * for Miao it is an incomplete turn, especially after a read followed by a
   * promised write. Queue one bounded continuation.
   *
   * Real tool calls, tool errors and ordinary stops are left untouched.
   */
  private recoverMalformedToolUse(assistant: AssistantMessage): void {
    if (this.malformedToolUseRecoveryUsed) return;

    const stopReason = String(assistant.stopReason ?? '');
    if (stopReason !== 'toolUse' && stopReason !== 'tool_use') return;

    this.malformedToolUseRecoveryUsed = true;
    this.agent.followUp(
      userMessage(
        'Continue the current task from the latest completed tool result. The previous response ' +
          'ended with tool-use status but contained no executable tool call. Do not stop on an ' +
          'intent statement: either perform the next needed tool call or, if the work is complete, ' +
          'write the requested deliverable and then briefly report its path.',
      ),
    );
  }

  /**
   * Usage for the turn this loop event closes, when it is one we should count.
   *
   * Read from the current model, not the session record, so a hot-swapped model
   * reports its own context window.
   */
  private readTurnUsage(event: AgentEvent): MiaoUsage | undefined {
    if (event.type !== 'message_end') return undefined;
    const message = event.message as AssistantMessage | undefined;
    if (!message || message.role !== 'assistant') return undefined;
    // Aborted and failed turns are excluded so `contextTokens` describes what is
    // actually in the transcript, matching context compaction.
    if (message.stopReason === 'aborted' || message.stopReason === 'error') return undefined;
    if (!message.usage) return undefined;
    const usage = toMiaoUsage(message.usage);
    return isCountableUsage(usage) ? usage : undefined;
  }

  private accrue(turn: MiaoUsage): void {
    const contextWindow = (this.agent.state.model as { contextWindow?: number } | undefined)
      ?.contextWindow;
    this.usage = accrueUsage(this.usage, turn, contextWindow);
    this.emitState();
  }

  private recordCompactionUsage(usage: MiaoUsage): void {
    this.usage = {
      ...this.usage,
      total: addUsage(this.usage.total, usage),
      compactionOperations: (this.usage.compactionOperations ?? 0) + 1,
    };
    this.emitState();
  }

  private trackStatus(event: AgentEvent): void {
    switch (event.type) {
      case 'agent_start':
        this.setStatus('thinking');
        break;
      case 'tool_execution_start':
        this.activeTool = event.toolName;
        this.setStatus('tool');
        break;
      case 'tool_execution_end':
        this.activeTool = undefined;
        if (this.status === 'tool') this.setStatus('thinking');
        break;
      default:
        break;
    }
  }

  /**
   * Report what context management did.
   *
   * Only a real summarization is event-worthy; observation elision happens on
   * most browsing turns and is carried on the state instead of the event stream.
   */
  private reportContext(info: ContextTransformInfo): void {
    if (info.summarizedMessages > 0) this.metrics.mark('compaction');
    // A fold that was asked for is always answered, even when it found nothing to
    // fold. A single-turn session has no earlier turn to cut on, so `/compact` there
    // legitimately does nothing — and "nothing at all" is indistinguishable from a
    // command that failed, which is what the user saw.
    if (info.compaction || info.summarizedMessages > 0 || info.requested) {
      this.emit({
        type: 'context-compacted',
        pressure: info.pressure,
        at: this.now(),
        sessionId: this.options.sessionId,
        runId: this.runId ?? 'run_unknown',
        tokensBefore: info.tokensBefore,
        tokensAfter: info.tokensAfter,
        summarizedMessages: info.summarizedMessages,
        elidedObservations: info.elidedObservations,
        summaryChars: info.summaryChars,
        ...(info.boundaryMessageIndex !== undefined
          ? { boundaryMessageIndex: info.boundaryMessageIndex }
          : {}),
        requested: info.requested,
        ...(info.compaction
          ? {
              operationId: info.compaction.operationId,
              reason: info.compaction.reason,
              outcome: info.compaction.outcome,
              selectedStartIndex: info.compaction.selectedStartIndex,
              selectedEndIndex: info.compaction.selectedEndIndex,
              retainedStartIndex: info.compaction.retainedStartIndex,
              ...(info.compaction.instructionsHash
                ? { instructionsHash: info.compaction.instructionsHash }
                : {}),
              ...(info.compaction.failureCode ? { failureCode: info.compaction.failureCode } : {}),
              ...(info.compaction.summaryUsage
                ? { summaryUsage: info.compaction.summaryUsage }
                : {}),
            }
          : {}),
      });
    }
    this.emitState();
  }

  private setStatus(status: MiaoAgentStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emitState();
  }

  private fail(error: MiaoAgentError): void {
    if (error.code === 'ABORTED') {
      this.setStatus('idle');
      this.emit({
        type: 'agent-aborted',
        at: this.now(),
        sessionId: this.options.sessionId,
        runId: this.runId ?? 'run_unknown',
      });
      return;
    }
    this.lastError = error;
    this.status = 'error';
    this.emitState();
    this.emit({
      type: 'agent-failed',
      at: this.now(),
      sessionId: this.options.sessionId,
      runId: this.runId ?? 'run_unknown',
      error,
    });
  }

  private emitState(): void {
    this.emit({
      type: 'session-state',
      at: this.now(),
      sessionId: this.options.sessionId,
      state: this.getState(),
    });
  }

  private emit(event: MiaoAgentEvent): void {
    this.events.emit(event);
  }
}
