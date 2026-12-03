import { parseMiaoNotice } from '../foundation/contracts';
import { inputTags, matchesPersistedInput } from '../sessions/input-tags';
import { MiaoModelConfigSchema } from '../foundation/contracts/agent/model';
import { isImageReferenceMimeType } from '../contracts/agent-service';
import type {
  AgentSessionImageReference,
  AgentSessionImageReferences,
  RunBinding,
} from '../contracts';
import type {
  SourcedContextContribution,
  ContextServiceOptions,
  PreparedContext,
  ContextServiceSnapshot,
} from '../context/context-service';
import { withResultResourceRead } from '../tools/local-resource-read';
import type { ContextProjection } from '../context/projection';
import {
  createInlineHtml,
  createInlineResult,
  documentSummary,
  inlineResultRef,
  insertInlineResults,
  type StoredInlineResult,
} from '../results/inline-result';
export interface PresentResultRequest {
  builder: string;
  input: Record<string, unknown>;
}
import { migrateInputJournal, SessionInputQueue, type InputDelivery } from './input-queue';
import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  AgentMessage,
  AgentTool,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from '../core';
import type { AssistantMessageEventStream, Model } from '../model/native/index';
import {
  safeAgentError,
  AGENT_INPUT_LIMITS,
  AgentMessageSenderSchema,
  AgentHostSenderSchema,
  type MiaoConversationPage,
  type InlineHtmlPublish,
  type InlineResultPublish,
  type AgentQueuedInput,
  type AgentOwnerAnswer,
  type AgentRunId,
  type AgentSessionId,
  type MiaoAgentEvent,
  type MiaoAgentSession,
  type MiaoAgentState,
  type MiaoCompactionMarker,
  type MiaoModelConfig,
  type MiaoRestoredSession,
  type MiaoSkillInfo,
  type MiaoThinkingLevel,
  type AgentImage,
  type HarnessOwnerRequest,
  type MiaoWorkflowRun,
  type MiaoWorkflowStep,
} from '../foundation/contracts/index';
import type { MiaoAgentEventBus } from '../events/runtime-events';
import { toConversation } from '../events/conversation';
import type { ModelRegistry } from '../model/model-registry';
import type { AgentAuthProvider } from '../model/auth-provider';
import {
  canonicalizeAgentTerminalError,
  MemoryAgentSessionStore,
  type AgentSessionStore,
} from '../sessions/session-store';
import type { ToolRegistry } from '../tools/tool-registry';
import { ToolExecutionPolicy } from '../foundation/tools/execution-policy';
import { AgentRuntimeError, AgentRuntimeAdmissionError } from '../errors/agent-errors';
import { MiaoAgent, type ToolCallAudit } from '../agent/miao-agent';
import { ContextManager, type ContextManagerOptions } from '../context/context-manager';
import { compactionBudgetFor, requestOutputBudget } from '../context/settings';
import type { MiaoModelCallJournal } from '../model/model-call-journal';
import { createSummarizer } from '../context/summarizer';
import {
  resolveRetryPolicy,
  type ModelRetryPolicy as ProviderRetryPolicy,
} from '../foundation/model/index';
import { MIAO_SYSTEM_PROMPT } from '../agent/framework-prompt';
import {
  conversationLanguage,
  restoredConversationLanguage,
  type ConversationLanguage,
} from '../agent/conversation-language';
import { contextHash, toolsFingerprint } from '../context/fingerprint';
import type { ContextResultStore } from '../context/spill';
import { createStreamMonitor, monitorStream } from './stream-monitor';
import { recordWorkflow } from './workflow-projection';

export interface CreateAgentSessionInput {
  /** Internal stable key used by durable service request recovery. */
  sessionId?: string;
  workspaceId: string;
  /** Required at the public Runtime boundary; optional only for older in-memory test harnesses. */
  agentId?: string;
  model?: MiaoModelConfig;
  title?: string;
  systemPrompt?: string;
}

export interface AgentContextInspectionView {
  live?: {
    prepared: PreparedContext | null;
    state: MiaoAgentState;
    projection: ContextProjection | ContextServiceSnapshot | undefined;
    messages: AgentMessage[];
  };
  persisted?: {
    projection: ContextProjection | ContextServiceSnapshot | undefined;
    context: MiaoAgentState['context'];
    updatedAt: number;
    messages: AgentMessage[];
  };
}
export interface AgentManagerOptions {
  canReleaseIdleSession?: (sessionId: string) => boolean;
  /** Host observer for the exact input consumed by a running turn. */
  onInputObserved?: (sessionId: string, inputId: string, runId: string) => void;
  canAutoDispatch?: (session: MiaoAgentSession) => boolean;
  /** A terminal Host Task permits missing old tool results to be marked unknown before a new turn. */
  shouldRepairAbandonedTools?: (sessionId: string) => boolean;
  /** Persist the provider's actual tool call before dispatch when the Host requests it. */
  checkpointToolCall?: (input: {
    workspaceId: string;
    agentId: string | null;
    sessionId: string;
    toolCallId: string;
    toolName: string;
  }) => boolean;
  /** The Host may restore only an independently verified original result. Null preserves uncertainty. */
  recoverInterruptedTool?: (input: {
    workspaceId: string;
    agentId: string | null;
    sessionId: string;
    taskId: string;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<{
    content: Array<
      { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
    >;
    details?: unknown;
    isError: boolean;
  } | null>;
  createAgent?: import('../agent/agent-factory').AgentFactoryOptions['create'];
  events: MiaoAgentEventBus;
  onOwnerAnswerObserved?: (sessionId: string, answer: AgentOwnerAnswer, inputId: string) => void;
  onOwnerAnswerModelContext?: (
    sessionId: string,
    answer: AgentOwnerAnswer,
    inputId: string,
    runId: string | null,
  ) => void;
  onOwnerAnswerCheckpointError?: (
    sessionId: string,
    answer: AgentOwnerAnswer,
    inputId: string,
    stage: 'checkpoint' | 'receipt',
    error: unknown,
  ) => void;
  modelRegistry: ModelRegistry;
  authProvider: AgentAuthProvider;
  toolRegistry: ToolRegistry;
  getDefaultModel: () => MiaoModelConfig;
  buildResult?: (request: PresentResultRequest) => InlineResultPublish;
  /** Session-scoped tools (e.g. the browser tools bound to this workspace). */
  getSessionTools?: (record: MiaoAgentSession, getRunId: () => string) => AgentTool[];
  /** One final assembly boundary for global and session tools before all consumers. */
  resolveTools?: (record: MiaoAgentSession, tools: readonly AgentTool[]) => AgentTool[];
  getPreparationError?: (
    sessionId: string,
  ) => import('../foundation/contracts/index').MiaoAgentError | undefined;
  getPromptIdentity?: (session: MiaoAgentSession) => unknown;
  getDynamicContext?: (session: MiaoAgentSession) => string | Promise<string>;
  getContextBinding?: (session: MiaoAgentSession) => RunBinding;
  getContextContributions?: (
    session: MiaoAgentSession,
    signal?: AbortSignal,
  ) => readonly SourcedContextContribution[] | Promise<readonly SourcedContextContribution[]>;
  /** Current Harness Task for an input steered directly into a live run. */
  taskForInput?: (sessionId: string, runId: string | null) => string | null;
  canRetryContextRecovery?: (sessionId: string) => boolean;
  shouldYieldAfterTurn?: (sessionId: string) => boolean;
  createResultStore?: (session: MiaoAgentSession) => ContextResultStore | undefined;
  /** Host projection run against transcript messages; only its small reference result crosses the boundary. */
  projectSessionImageReferences?: (
    messages: readonly AgentMessage[],
    retain?: (data: string, mimeType: string) => Promise<string>,
  ) => AgentSessionImageReferences | Promise<AgentSessionImageReferences>;
  abortInput?: (sessionId: string) => Promise<void>;
  beforePrompt?: (
    record: MiaoAgentSession,
    text: string,
    input?: {
      inputId: string;
      source?: import('../foundation/contracts/index').AgentMessageSource;
      sender?: import('../foundation/contracts/index').AgentInputSender;
      continuation?: import('../foundation/contracts/index').AgentInputContinuation;
      messages?: readonly AgentQueuedInput[];
    },
  ) => void | Promise<void>;
  /** System prompt builder; receives the tool names this session can call. */
  /**
   * Compose a session's system prompt.
   *
   * Given the session as well as its tool names, because the prompt states capabilities the
   * tool names only imply. `browser_screenshot` is missing when the selected model cannot
   * accept images, and saying so needs the model — which is per session, and is exactly the
   * kind of fact that must not be guessed at from a list of names.
   */
  getSystemPrompt?: (context: {
    toolNames: readonly string[];
    session: MiaoAgentSession;
  }) => string;
  /**
   * The skills available to a session's tool set.
   *
   * Injected rather than owned: `SkillRegistry` lives on the runtime, and the
   * manager only needs the names and descriptions to report.
   */
  listSkills?: (toolNames: readonly string[], session: MiaoAgentSession) => MiaoSkillInfo[];
  store?: AgentSessionStore;
  modelCalls?: MiaoModelCallJournal;
  toolExecution?: 'parallel' | 'sequential';
  toolResultAuthority?: (
    session: MiaoAgentSession,
  ) => import('../core/protocol').AgentOptions['toolResultAuthority'];
  onBeforeToolCall?: (audit: ToolCallAudit) => { block?: boolean; reason?: string } | undefined;
  /** Host-owned read classification for multiplexed plugin tools. */
  isReadOnlyPluginCall?: (audit: ToolCallAudit) => boolean;
  onPluginBeforeToolCall?: (
    session: MiaoAgentSession,
    context: BeforeToolCallContext,
    signal?: AbortSignal,
  ) => Promise<BeforeToolCallResult | undefined>;
  onAgentEvent?: (
    session: MiaoAgentSession,
    event: AgentEvent,
    signal: AbortSignal,
  ) => Promise<void> | void;
  onAfterToolCall?: (audit: ToolCallAudit) => void;
  /**
   * Provider retry budget. Read per request, not per session, so a settings
   * change applies to sessions that are already open.
   */
  retry?: () => Partial<ProviderRetryPolicy> | undefined;
  /** Transport override, forwarded to the model adapter (proxies, and offline retry tests). */
  fetch?: typeof globalThis.fetch;
  /** HTTP request timeout (connection establishment). */
  httpTimeoutMs?: number;
  /** Whether an `ask_user` card is still waiting, so a restored one can be shown as expired. */
  isAskPending?: (askId: string) => boolean;
  /** Durable Owner request status, authoritative over any interrupted tool result in the transcript. */
  getOwnerRequest?: (
    sessionId: string,
    askId: string,
  ) => Pick<HarnessOwnerRequest, 'status' | 'answer'> | null;
  /** Stream inactivity timeout (time between events after connection). */
  streamIdleTimeoutMs?: number;
  /** Total timeout including all retries. */
  totalStreamTimeoutMs?: number;
  /** Context-management overrides. Tests inject a summarizer to stay offline. */
  context?: {
    prepareSummaryPrefix?: (
      sessionId: string,
      transcript: AgentMessage[],
      context: import('../model/native/index').Context,
      signal: AbortSignal,
      tools: AgentTool[],
    ) => Promise<import('../model/native/index').Context>;
    summarize?: ContextManagerOptions['summarize'];
    policy?: { id: string; version: string | number };
    resolveTextTokenizer?: ContextServiceOptions['resolveTextTokenizer'];
    resolveRequestTokenizer?: ContextServiceOptions['resolveRequestTokenizer'];
    budget?: ContextManagerOptions['budget'];
    absoluteLimitTokens?: () => number;
    observationPrune?: ContextManagerOptions['observationPrune'];
    resultTextLimits?: Readonly<Record<string, number>>;
    compaction?: ContextManagerOptions['compaction'];
    /** Override the model's context window (tests, and small local models). */
    contextWindow?: number;
  };
  now?: () => number;
}

interface ManagedSession {
  lastUsed: number;
  record: MiaoAgentSession;
  agent: MiaoAgent;
  systemPrompt: string;
  /**
   * True when `systemPrompt` was composed from the tool set rather than supplied by the
   * caller, which is what makes it safe to recompose when the tools change.
   */
  promptFromToolSet: boolean;
  /** Sticky conversation language; represented only in appended snapshots. */
  language?: ConversationLanguage;
  toolsHash: string;
  skillsHash: string;
  identityHash: string;
  workflow: MiaoWorkflowStep[];
  workflowRuns: MiaoWorkflowRun[];
  contextStartIndex: number;
  displayStartIndex: number;
  lastCompaction?: MiaoCompactionMarker;
  activeWorkflowRun?: Pick<MiaoWorkflowRun, 'runId' | 'userMessageIndex' | 'startedAt'>;
}

function newSessionId(): AgentSessionId {
  return `as_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function cloneWorkflow(steps: readonly MiaoWorkflowStep[]): MiaoWorkflowStep[] {
  return steps.map((step) => ({ ...step, ...(step.trail ? { trail: { ...step.trail } } : {}) }));
}

function cloneWorkflowRuns(runs: readonly MiaoWorkflowRun[]): MiaoWorkflowRun[] {
  return runs.map((run) => ({ ...run }));
}

function workflowForMessages(
  messages: readonly AgentMessage[],
  workflow: readonly MiaoWorkflowStep[],
): MiaoWorkflowStep[] {
  const toolCallIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type === 'toolCall') toolCallIds.add(part.id);
    }
  }
  return cloneWorkflow(workflow.filter((step) => toolCallIds.has(step.id)));
}

/**
 * Owns agent sessions and their `MiaoAgent` instances.
 *
 * A workspace can host many sessions; nothing here assumes a single global
 * agent.
 */
const MAX_RESULTS_PER_RUN = 4;
/** The shortest time between two saves that are only a run's progress. */
const MIN_MID_RUN_SAVE_GAP_MS = 5_000;

export class AgentManager {
  private sweepTimer?: ReturnType<typeof setInterval>;
  private sweeping?: Promise<void>;
  private readonly sessions = new Map<AgentSessionId, ManagedSession>();
  private readonly interruptions = new Map<AgentSessionId, Promise<void>>();
  private readonly store: AgentSessionStore;
  private readonly now: () => number;
  readonly inputs: SessionInputQueue;
  private readonly unsubscribePersist: () => void;
  private lastPersistError?: unknown;
  private readonly toolExecutionPolicy = new ToolExecutionPolicy();
  private readonly pendingInlineResults = new Map<
    string,
    { runId: string; results: Map<string, StoredInlineResult> }
  >();
  private readonly inlinePublications = new Map<string, Promise<void>>();

  constructor(private readonly options: AgentManagerOptions) {
    this.store = options.store ?? new MemoryAgentSessionStore();
    this.now = options.now ?? (() => Date.now());
    this.inputs = new SessionInputQueue(
      {
        canAutoDispatch: (id) => {
          const session = this.sessions.get(id)?.record;
          return !!session && (this.options.canAutoDispatch?.(session) ?? true);
        },
        quarantined: (id, inputIds) => {
          for (const message of this.getAgent(id).getMessages()) {
            if (message.role === 'user' && inputIds.includes(inputTags(message).id ?? ''))
              (
                message as typeof message & { miaoInputQuarantined?: boolean }
              ).miaoInputQuarantined = true;
          }
        },
        state: (id) => this.getAgent(id).inputStatus(),
        taskForInput: (id, runId) => this.options.taskForInput?.(id, runId) ?? null,
        load: (id) => this.store.loadInputJournal?.(id) ?? Promise.resolve(undefined),
        save: async (id, journal) => {
          await this.store.saveInputJournal?.(id, journal);
        },
        transferJournals: async (input) => {
          if (!this.store.transferInputJournals)
            throw Object.assign(new Error('AGENT_INPUT_TRANSFER_UNAVAILABLE'), {
              code: 'AGENT_INPUT_TRANSFER_UNAVAILABLE',
            });
          await this.store.transferInputJournals(input);
        },
        validate: (id, images) => {
          const managed = this.sessions.get(id);
          if (!managed) throw new AgentRuntimeError('SESSION_NOT_FOUND', '会话不存在');
          this.assertImageInput(managed, images);
        },
        prompt: (id, text, images, delivery, inputId, source, sender, ownerAnswer, continuation) =>
          this.prompt(id, text, images, {
            delivery,
            inputId,
            source,
            ...(sender ? { sender } : {}),
            ...(ownerAnswer ? { ownerAnswer } : {}),
            ...(continuation ? { continuation } : {}),
          }),
        promptBatch: (id, messages, delivery) => this.promptBatch(id, messages, delivery),
        accepted: (id, inputId) =>
          this.getAgent(id)
            .getMessages()
            .some(
              (message) =>
                message.role === 'user' &&
                (!('miaoOwnerAnswer' in message) ||
                  this.persistedOwnerInputs.has(JSON.stringify([id, inputId]))) &&
                inputTags(message).id === inputId,
            ),
        acceptedDurable: (id, inputId) => this.hasPersistedInput(id, inputId),
        steer: (id, text, images, inputId, source, sender, ownerAnswer) =>
          this.getAgent(id).steer(text, images, inputId, source, sender, ownerAnswer),
        takePendingSteer: (id, inputId) => this.getAgent(id).takePendingSteer(inputId),
        replaceSteers: (id, messages) => this.getAgent(id).replaceSteers(messages),
        clear: (id) => this.getAgent(id).clearInputs(),
        abort: async (id) => {
          if (this.options.abortInput) await this.options.abortInput(id);
          else this.getAgent(id).abort();
          await this.getAgent(id).waitForCurrentRun();
        },
        idle: (id) => this.getAgent(id).waitForCurrentRun(),
        changed: (state) =>
          this.options.events.emit({
            type: 'input-state',
            at: this.now(),
            sessionId: state.sessionId,
            state,
          }),
        delivered: (sessionId, message, runId) =>
          this.options.events.emit({
            type: 'user-message',
            at: this.now(),
            sessionId,
            text: message.text,
            images: message.images,
            delivery: 'steer',
            source: message.source,
            ...(message.sender ? { sender: message.sender } : {}),
            ...(message.ownerAnswer ? { ownerAnswer: message.ownerAnswer } : {}),
            inputId: message.id,
            ...(runId ? { runId } : {}),
          }),
      },
      this.now,
    );

    this.unsubscribePersist = options.events.subscribe((event) => {
      if ('sessionId' in event) {
        const managed = this.sessions.get(event.sessionId);
        if (managed) {
          managed.lastUsed = this.now();
          recordWorkflow(managed, () => managed.agent.getMessages().length, event);
        }
        if (['agent-started', 'tool-started', 'tool-completed', 'tool-failed'].includes(event.type))
          void this.inputs.refresh(event.sessionId).catch((error) => {
            this.lastPersistError = error;
          });
        if (
          event.type === 'agent-idle' ||
          event.type === 'agent-failed' ||
          event.type === 'agent-aborted'
        ) {
          const endReason =
            event.type === 'agent-failed'
              ? 'failed'
              : event.type === 'agent-aborted'
                ? 'stopped'
                : 'normal';
          // Publishing results and settling the queue are independent obligations. A failed
          // publication is recorded, but it must not skip the turn's queue close-out: an
          // unconsumed steer would otherwise never convert and the next batch never start.
          void this.finishInlineResults(event)
            .catch((error) => {
              this.lastPersistError = error;
            })
            .then(() => this.inputs.end(event.sessionId, endReason, event.runId ?? null))
            .catch((error) => {
              this.lastPersistError = error;
            });
        }
        if (event.type === 'owner-request')
          void this.inputs
            .state(event.sessionId)
            .then(async (state) => {
              if (event.request.deliveryMode === 'nonblocking') return;
              if (event.request.status === 'pending') {
                await this.inputs.pause(event.sessionId, 'waiting_for_user');
                return;
              }
              // Answering is an explicit user action; a pause left by a stopped/failed run resumes.
              if (event.request.status === 'answered') {
                await this.inputs.ownerActed(event.sessionId);
                return;
              }
              if (state.paused === 'waiting_for_user')
                await this.inputs.pause(event.sessionId, null);
            })
            .catch((error) => {
              this.lastPersistError = error;
            });
      }
      // Save on start as well as terminal events: a restart during a new run
      // must not resurrect the previous failure, and rejected runs may have no
      // `agent-idle` event at all. Compaction persists the full transcript too.
      if (event.type === 'user-message')
        queueMicrotask(() => {
          void this.persistTranscript(event.sessionId);
        });
      if (
        'sessionId' in event &&
        [
          'agent-started',
          'agent-idle',
          'agent-failed',
          'agent-aborted',
          'context-compacted',
        ].includes(event.type)
      ) {
        void this.persistTranscript(event.sessionId);
      } else if (
        event.type === 'context-metrics' ||
        event.type === 'message-completed' ||
        event.type === 'tool-batch-completed' ||
        event.type === 'tool-completed' ||
        event.type === 'tool-failed'
      ) {
        // Transcript durability must not depend on optional request-accounting events.
        // Defer until this event's message/result has entered the local projection.
        queueMicrotask(() => this.persistSoon(event.sessionId));
      }
    });
  }

  /** Host publication never enters the provider transcript or starts a model call. */
  async publishInlineResult(
    workspaceId: string,
    sessionId: string,
    input: InlineResultPublish | InlineHtmlPublish,
  ) {
    return this.serializeInlinePublication(sessionId, async () => {
      await this.assertResultSession(workspaceId, sessionId);
      await this.restoreSession(sessionId);
      const agent = this.getAgent(sessionId);
      if (agent.isRunning()) throw new Error('INLINE_RESULT_SESSION_BUSY');
      await this.persistTranscript(sessionId, true);
      const scope = { workspaceId, sessionId },
        anchor = agent.getMessages().length - 1;
      const record =
        'kind' in input && input.kind === 'html'
          ? createInlineHtml(input, scope, anchor, this.now())
          : createInlineResult(input as InlineResultPublish, scope, anchor, this.now());
      return this.saveInlineResult(record);
    });
  }

  /** Only a host builder can prepare a result; actual publication waits for normal idle. */
  async queueInlineResult(
    workspaceId: string,
    sessionId: string,
    runId: string | undefined,
    request: PresentResultRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.assertResultSession(workspaceId, sessionId);
    signal?.throwIfAborted();
    const agent = this.getAgent(sessionId);
    if (!runId || !agent.isRunning() || agent.getState().runId !== runId)
      throw new Error('INLINE_RESULT_RUN_CHANGED');
    if (!this.options.buildResult) throw new Error('RESULT_BUILDER_UNAVAILABLE');
    const result = createInlineResult(
      this.options.buildResult(request),
      { workspaceId, sessionId },
      -1,
      this.now(),
    );
    const pending = this.pendingInlineResults.get(sessionId);
    const results =
      pending?.runId === runId ? pending.results : new Map<string, StoredInlineResult>();
    const existing = results.get(result.key);
    if (existing && existing.requestHash !== result.requestHash)
      throw new Error('INLINE_RESULT_KEY_CONFLICT');
    if (!existing) results.set(result.key, result);
    this.pendingInlineResults.set(sessionId, { runId, results });
  }

  /**
   * A page the model wrote waits like any other result for the run to end normally. It is checked
   * now, so a page that cannot be kept comes back to the model as an error it can fix.
   */
  async queueInlineHtml(
    workspaceId: string,
    sessionId: string,
    runId: string | undefined,
    request: InlineHtmlPublish,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.assertResultSession(workspaceId, sessionId);
    signal?.throwIfAborted();
    const agent = this.getAgent(sessionId);
    if (!runId || !agent.isRunning() || agent.getState().runId !== runId)
      throw new Error('INLINE_RESULT_RUN_CHANGED');
    const result = createInlineHtml(request, { workspaceId, sessionId }, -1, this.now());
    const pending = this.pendingInlineResults.get(sessionId);
    const results =
      pending?.runId === runId ? pending.results : new Map<string, StoredInlineResult>();
    const existing = results.get(result.key);
    if (existing && existing.requestHash !== result.requestHash)
      throw new Error('INLINE_RESULT_KEY_CONFLICT');
    if (!existing && results.size >= MAX_RESULTS_PER_RUN) throw new Error('INLINE_RESULT_TOO_MANY');
    if (!existing) results.set(result.key, result);
    this.pendingInlineResults.set(sessionId, { runId, results });
  }

  private async saveInlineResult(record: StoredInlineResult) {
    const saved = await this.store.saveInlineResult(record);
    const result = inlineResultRef(saved.document);
    if (saved.document.id === record.document.id)
      this.options.events.emit({
        type: 'inline-result-published',
        at: saved.document.createdAt,
        sessionId: saved.document.sessionId,
        result,
        summary: documentSummary(saved.document),
      });
    return result;
  }

  private serializeInlinePublication<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const current = (this.inlinePublications.get(sessionId) ?? Promise.resolve()).then(work);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    this.inlinePublications.set(sessionId, settled);
    void settled.then(() => {
      if (this.inlinePublications.get(sessionId) === settled)
        this.inlinePublications.delete(sessionId);
    });
    return current;
  }

  async waitForInlineResults(sessionId: string): Promise<void> {
    while (this.inlinePublications.has(sessionId)) await this.inlinePublications.get(sessionId);
  }

  private finishInlineResults(
    event: Extract<MiaoAgentEvent, { type: 'agent-idle' | 'agent-failed' | 'agent-aborted' }>,
  ): Promise<void> {
    const pending = this.pendingInlineResults.get(event.sessionId);
    if (!pending || pending.runId !== event.runId) return Promise.resolve();
    this.pendingInlineResults.delete(event.sessionId);
    if (event.type !== 'agent-idle' || event.state.status !== 'idle') return Promise.resolve();
    const agent = this.getAgent(event.sessionId);
    const anchor = agent.getMessages().length - 1;
    return this.serializeInlinePublication(event.sessionId, async () => {
      await this.persistTranscript(event.sessionId, true);
      for (const result of pending.results.values()) {
        if (agent.isRunning() || agent.getState().runId !== pending.runId)
          throw new Error('INLINE_RESULT_RUN_CHANGED');
        await this.saveInlineResult({
          ...result,
          afterTranscriptIndex: anchor,
          document: { ...result.document, createdAt: this.now() },
        });
      }
    }).catch((error) => {
      this.lastPersistError = error;
      throw error;
    });
  }

  private async assertResultSession(workspaceId: string, sessionId: string): Promise<void> {
    const session = await this.store.load(sessionId);
    if (!session || session.workspaceId !== workspaceId) throw new Error('INLINE_RESULT_NOT_FOUND');
  }

  async readInlineResult(workspaceId: string, sessionId: string, id: string) {
    await this.assertResultSession(workspaceId, sessionId);
    return (
      (await this.store.listInlineResults(sessionId)).find((result) => result.document.id === id) ??
      null
    );
  }

  async listInlineResultRefs(workspaceId: string, sessionId: string) {
    await this.assertResultSession(workspaceId, sessionId);
    return (await this.store.listInlineResults(sessionId)).map((entry) => ({
      afterTranscriptIndex: entry.afterTranscriptIndex,
      createdAt: entry.document.createdAt,
      result: inlineResultRef(entry.document),
      summary: documentSummary(entry.document),
    }));
  }

  async readDeveloperTranscript(workspaceId: string, sessionId: string) {
    const session = await this.store.load(sessionId);
    if (!session || session.workspaceId !== workspaceId)
      throw new Error('DEV_CLI_SESSION_NOT_FOUND');
    const active = this.sessions.get(sessionId);
    return {
      session,
      messages:
        active?.agent.getMessages() ?? (await this.store.loadTranscript(sessionId))?.messages ?? [],
      state: active?.agent.getState() ?? null,
      recoveredFromStorage: !active,
    };
  }

  async readDeveloperTranscriptRange(
    workspaceId: string,
    sessionId: string,
    range: { from?: number; before?: number; limit: number },
  ) {
    const session = await this.store.load(sessionId);
    if (!session || session.workspaceId !== workspaceId)
      throw new Error('DEV_CLI_SESSION_NOT_FOUND');
    const active = this.sessions.get(sessionId);
    if (!active) {
      const saved = await this.store.readTranscriptRange?.(sessionId, range);
      if (saved) return saved;
    }
    const messages =
      active?.agent.getMessages() ?? (await this.store.loadTranscript(sessionId))?.messages ?? [];
    const total = messages.length;
    const upper = Math.min(range.before ?? total, total);
    const start =
      range.from === undefined ? Math.max(0, upper - range.limit) : Math.min(range.from, upper);
    const end = range.from === undefined ? upper : Math.min(upper, start + range.limit);
    return { start, total, messages: messages.slice(start, end) };
  }

  /** Project only attachment metadata; the full transcript never crosses the service boundary. */
  async sessionImageReferences(
    workspaceId: string,
    sessionId: string,
    limit = 60,
  ): Promise<AgentSessionImageReferences> {
    const project = this.options.projectSessionImageReferences;
    if (!project)
      throw Object.assign(
        new Error('The Host has not configured Session image reference projection.'),
        { code: 'SESSION_IMAGE_REFERENCES_UNAVAILABLE' },
      );
    const data = await this.readDeveloperTranscript(workspaceId, sessionId);
    const store = this.options.createResultStore?.(data.session);
    const retain = store?.saveImage
      ? (value: string, mimeType: string) => store.saveImage!(value, mimeType)
      : undefined;
    const messages = data.messages.slice(Math.max(0, data.messages.length - limit));
    const projected = await project(messages, retain);
    const pick = (value: unknown): AgentSessionImageReference => {
      const reference = value as Record<string, unknown> | null;
      if (
        !reference ||
        typeof reference !== 'object' ||
        Array.isArray(reference) ||
        typeof reference.imageRef !== 'string' ||
        !/^image_[a-f0-9]{64}$/.test(reference.imageRef) ||
        !isImageReferenceMimeType(reference.mimeType) ||
        !Number.isSafeInteger(reference.position) ||
        Number(reference.position) < 1 ||
        (reference.label !== undefined &&
          (typeof reference.label !== 'string' || reference.label.length > 200)) ||
        (reference.turnsAgo !== undefined &&
          (!Number.isSafeInteger(reference.turnsAgo) || Number(reference.turnsAgo) < 1))
      )
        throw Object.assign(new Error('The Session image reference projection is invalid.'), {
          code: 'SESSION_IMAGE_REFERENCES_INVALID',
        });
      return {
        imageRef: reference.imageRef,
        mimeType: reference.mimeType,
        position: Number(reference.position),
        ...(reference.label !== undefined ? { label: reference.label } : {}),
        ...(reference.turnsAgo !== undefined ? { turnsAgo: Number(reference.turnsAgo) } : {}),
      };
    };
    if (!Array.isArray(projected?.current) || !Array.isArray(projected.earlier))
      throw Object.assign(new Error('The Session image reference projection is invalid.'), {
        code: 'SESSION_IMAGE_REFERENCES_INVALID',
      });
    // Construct the allowed shape before the service performs its first serialization.
    return { current: projected.current.map(pick), earlier: projected.earlier.map(pick) };
  }

  /** Last persistence failure, if any. Persistence never breaks a run. */
  getPersistError(): unknown {
    return this.lastPersistError;
  }

  /**
   * A save writes the whole transcript: stringify, compress, encrypt, one SQLite row. That is
   * milliseconds for a short chat and over a second for a long one (a 1,700-message session was
   * 5 MB compressed), all of it on the one thread that also answers tool requests and heartbeats.
   * Model completions and tool events can arrive frequently, so saving on every event would make
   * a long session spend most of its time re-saving itself and get slower the longer it ran.
   *
   * Mid-run saves are therefore spaced by the last one's cost (it may use at most about a tenth
   * of the thread), never closer than `MIN_MID_RUN_SAVE_GAP_MS`. The run's start, end, failure,
   * abort and compaction still save at once, and each of those also covers a pending save.
   */
  private readonly midRun = new Map<
    AgentSessionId,
    { savedAt: number; cost: number; timer?: ReturnType<typeof setTimeout> }
  >();

  private persistSoon(sessionId: AgentSessionId): void {
    const state = this.midRun.get(sessionId) ?? { savedAt: 0, cost: 0 };
    this.midRun.set(sessionId, state);
    if (state.timer) return;
    const wait = Math.max(MIN_MID_RUN_SAVE_GAP_MS, state.cost * 10) - (Date.now() - state.savedAt);
    if (wait <= 0) {
      void this.persistTranscript(sessionId);
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.persistTranscript(sessionId);
    }, wait);
    state.timer.unref?.();
  }

  private dropMidRun(sessionId: AgentSessionId): void {
    const state = this.midRun.get(sessionId);
    if (state?.timer) clearTimeout(state.timer);
    this.midRun.delete(sessionId);
  }

  private readonly transcriptWrites = new Map<AgentSessionId, Promise<void>>();
  private readonly inputCheckpoints = new Map<
    string,
    { resolve(): void; reject(error: unknown): void }
  >();
  private inputCheckpointKey(sessionId: string, inputId: string): string {
    return JSON.stringify([sessionId, inputId]);
  }
  /** Wait for exact persisted message identities without holding the Session until the run ends. */
  private async checkpointPromptInputs(
    sessionId: string,
    inputIds: readonly string[],
    start: () => Promise<void>,
  ): Promise<void> {
    const slots = inputIds.map((inputId) => {
      const key = this.inputCheckpointKey(sessionId, inputId);
      if (this.inputCheckpoints.has(key)) throw new Error('INPUT_CHECKPOINT_CONFLICT');
      let resolve!: () => void, reject!: (error: unknown) => void;
      const promise = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      void promise.catch(() => undefined);
      const slot = { resolve, reject };
      this.inputCheckpoints.set(key, slot);
      return { key, inputId, slot, promise };
    });
    try {
      await start();
      await Promise.race([
        Promise.all(slots.map((slot) => slot.promise)),
        this.getAgent(sessionId)
          .waitForCurrentRun()
          .then(async () => {
            for (const slot of slots)
              if (!(await this.hasPersistedInput(sessionId, slot.inputId)))
                throw new AgentRuntimeError(
                  'RUNTIME_ERROR',
                  'The input has no durable transcript acknowledgement.',
                );
          }),
      ]);
    } finally {
      for (const { key, slot } of slots)
        if (this.inputCheckpoints.get(key) === slot) this.inputCheckpoints.delete(key);
    }
  }
  private readonly persistedOwnerInputs = new Set<string>();
  isOwnerAnswerPersisted(sessionId: string, inputId: string): boolean {
    return this.persistedOwnerInputs.has(JSON.stringify([sessionId, inputId]));
  }
  async hasPersistedInput(sessionId: string, inputId: string): Promise<boolean> {
    const transcript = await this.store.loadTranscript(sessionId);
    return (
      transcript?.messages.some(
        (message) =>
          message.role === 'user' &&
          !('miaoInputQuarantined' in message && message.miaoInputQuarantined === true) &&
          (!('miaoOwnerAnswer' in message) ||
            ('miaoOwnerAnswerCheckpoint' in message &&
              message.miaoOwnerAnswerCheckpoint === 'confirmed')) &&
          matchesPersistedInput(message, inputId),
      ) === true
    );
  }
  private persistTranscript(sessionId: AgentSessionId, strict = false): Promise<void> {
    const previous = this.transcriptWrites.get(sessionId) ?? Promise.resolve();
    const write = previous
      .catch(() => undefined)
      .then(() => this.writeTranscript(sessionId, strict));
    this.transcriptWrites.set(sessionId, write);
    void write
      .finally(() => {
        if (this.transcriptWrites.get(sessionId) === write) this.transcriptWrites.delete(sessionId);
      })
      .catch(() => undefined);
    return write;
  }

  private async writeTranscript(sessionId: AgentSessionId, strict = false): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    const pending = this.midRun.get(sessionId);
    if (pending?.timer) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    const startedAt = Date.now();
    try {
      const state = structuredClone(managed.agent.getState());
      const live = managed.agent.getMessages();
      const captured = this.store.captureTranscriptMessages?.(sessionId, live);
      const messages = captured ? live : structuredClone(live);
      const projection = structuredClone(managed.agent.getContextProjection());
      const usage = structuredClone(managed.agent.getUsage());
      const workflow = cloneWorkflow(managed.workflow),
        workflowRuns = cloneWorkflowRuns(managed.workflowRuns);
      const contextStartIndex = managed.contextStartIndex,
        displayStartIndex = managed.displayStartIndex;
      const lastCompaction = managed.lastCompaction ? { ...managed.lastCompaction } : undefined;
      const terminalError =
        state.status === 'error' && state.error && state.runId
          ? { runId: state.runId, ...safeAgentError(state.error) }
          : undefined;
      const display = {
        session: structuredClone(managed.record),
        state: structuredClone(this.getState(sessionId)),
        messages: await this.projectConversation(
          sessionId,
          messages,
          workflow,
          workflowRuns,
          displayStartIndex,
        ),
      };
      const metadata = {
        display,
        contextStartIndex,
        displayStartIndex,
        projection,
        usage,
        context: state.context
          ? {
              ...state.context,
              ...(lastCompaction ? { lastCompaction } : {}),
            }
          : undefined,
        ...(workflow.length > 0 ? { workflow } : {}),
        ...(workflowRuns.length > 0 ? { workflowRuns } : {}),
        ...(terminalError ? { terminalError } : {}),
        updatedAt: this.now(),
      };
      if (captured) await captured(metadata);
      else await this.store.saveTranscript({ sessionId, messages, ...metadata });
      this.lastPersistError = undefined;
      const saved = this.midRun.get(sessionId) ?? { savedAt: 0, cost: 0 };
      saved.savedAt = Date.now();
      saved.cost = saved.savedAt - startedAt;
      this.midRun.set(sessionId, saved);
    } catch (error) {
      // A full disk must not take the conversation down with it.
      this.lastPersistError = error;
      if (strict) throw error;
    }
  }

  /**
   * Reject models the library does not know.
   *
   * While the model library is loaded it is the allowlist: the provider would
   * happily serve hundreds of other models, and billing someone for a model
   * they never chose is not an acceptable default. `faux` is exempt because it
   * only exists in tests.
   */
  private assertModelAllowed(model: MiaoModelConfig): void {
    if (model.providerId === 'faux') return;
    if (!this.options.modelRegistry.isAllowed(model)) {
      throw new AgentRuntimeError(
        'MODEL_NOT_FOUND',
        `Model is not in the Miao model library: ${model.providerId}/${model.modelId}`,
      );
    }
  }

  /** Capacity overrides narrow the actual request model, not only compaction heuristics. */
  private withContextCapacity(model: Model): Model {
    const limit = this.options.context?.contextWindow;
    if (limit === undefined) return model;
    if (!Number.isSafeInteger(limit) || limit <= 0)
      throw new AgentRuntimeError('INVALID_COMMAND', 'Context window must be a positive integer.');
    return {
      ...model,
      contextWindow:
        Number.isFinite(model.contextWindow) && model.contextWindow > 0
          ? Math.min(model.contextWindow, limit)
          : limit,
    };
  }

  private buildAgent(
    record: MiaoAgentSession,
    systemPrompt: string,
    getRunId: () => string,
    sessionTools: AgentTool[],
  ): MiaoAgent {
    const resolvedModel = this.options.modelRegistry.resolve(record.model);
    const piModel = resolvedModel ? this.withContextCapacity(resolvedModel) : undefined;
    if (!piModel) {
      throw new AgentRuntimeError(
        'MODEL_NOT_FOUND',
        `Model not found: ${record.model.providerId}/${record.model.modelId}`,
      );
    }
    const models = this.options.modelRegistry.collection;

    // Max output: per-session override wins, then the model library, then the
    // provider's own default (when the library says "no cap").
    const libraryConfig = this.options.modelRegistry.effective(
      record.model.providerId,
      record.model.modelId,
    );
    const maxOutputTokens =
      record.model.maxOutputTokens ?? libraryConfig?.maxOutputTokens ?? undefined;
    // The model adapter defaults `maxRetries` to 0; the budget is Miao's decision. It is read
    // inside the closure so that changing the setting affects open sessions.
    const readRetry = this.options.retry;
    const streamFn = (
      model: Parameters<typeof models.streamSimple>[0],
      context: Parameters<typeof models.streamSimple>[1],
      options?: Parameters<typeof models.streamSimple>[2],
    ) => {
      const retry = resolveRetryPolicy(readRetry?.());
      const currentModel = built.agent?.getState().model ?? record.model;
      const outputCap =
        currentModel.maxOutputTokens ??
        this.options.modelRegistry.effective(currentModel.providerId, currentModel.modelId)
          ?.maxOutputTokens ??
        undefined;

      // Create stream monitor for inactivity detection
      const monitor = createStreamMonitor({
        inactivityTimeoutMs: this.options.streamIdleTimeoutMs ?? 60_000,
        totalTimeoutMs: this.options.totalStreamTimeoutMs,
        signal: options?.signal,
        onInactivityTimeout: () => {
          console.warn(`[stream-monitor] Inactivity timeout for session ${record.id}`);
        },
        onTotalTimeout: () => {
          console.warn(`[stream-monitor] Total timeout for session ${record.id}`);
        },
      });

      // Pass monitor signal to the stream. Keep the stream's `result()` contract
      // while reporting every provider event and disposing timers when the
      // response ends. Returning the raw stream here used to leak one timer per
      // turn, which produced repeated inactivity warnings long after the Agent
      // had gone idle.
      try {
        const effectiveOptions = {
          ...(options ?? {}),
          ...(outputCap !== undefined
            ? {
                maxTokens: Math.min(
                  requestOutputBudget(model.contextWindow, outputCap),
                  options?.maxTokens ?? Number.POSITIVE_INFINITY,
                  model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
                ),
              }
            : {}),
          reasoning: options?.reasoning ?? currentModel.thinkingLevel ?? 'off',
          maxRetries: retry.maxRetries,
          maxRetryDelayMs: retry.maxRetryDelayMs,
          ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
          timeoutMs: this.options.httpTimeoutMs ?? 30_000,
          signal: monitor.signal,
          sessionId: record.id,
        };
        const stream = this.options.modelCalls
          ? this.options.modelCalls.stream(models, model, context, effectiveOptions, {
              sessionId: record.id,
              workspaceId: record.workspaceId,
              runId: built.agent?.getState().runId,
              purpose: 'chat',
            })
          : models.streamSimple(model, context, effectiveOptions);
        return monitorStream(stream, monitor) as AssistantMessageEventStream;
      } catch (error) {
        monitor.dispose();
        throw error;
      }
    };
    // Context management needs the agent's *live* window (a session can swap
    // models) and a summarizer bound to the model in use, so it is built here
    // and reads the agent lazily.
    const built: { agent?: MiaoAgent } = {};
    const contextManager = new ContextManager({
      compaction: this.options.context?.compaction,
      maxOutputTokens: () => {
        const current = built.agent?.getState().model ?? record.model;
        return requestOutputBudget(
          built.agent?.getContextWindow() ?? piModel.contextWindow,
          current.maxOutputTokens ??
            this.options.modelRegistry.effective(current.providerId, current.modelId)
              ?.maxOutputTokens ??
            built.agent?.getMaxOutputTokens() ??
            maxOutputTokens ??
            piModel.maxTokens ??
            0,
        );
      },
      requestOverheadTokens: () => built.agent?.getRequestOverheadTokens() ?? 0,
      requestPressureTokens: (messages) => built.agent?.getRequestPressureTokens(messages),
      absoluteLimitTokens: this.options.context?.absoluteLimitTokens,
      contextWindow: () => built.agent?.getContextWindow() ?? piModel.contextWindow ?? 0,
      summarize:
        this.options.context?.summarize ??
        createSummarizer(
          models,
          (request) => {
            const currentConfig = built.agent?.getState().model ?? record.model;
            const config = request
              ? {
                  ...currentConfig,
                  providerId: request.route.providerId,
                  modelId: request.route.modelId,
                  thinkingLevel: request.route.thinkingLevel as NonNullable<
                    MiaoModelConfig['thinkingLevel']
                  >,
                  maxOutputTokens: request.route.maxOutputTokens,
                }
              : currentConfig;
            const current = this.options.modelRegistry.resolve(config);
            if (!current)
              throw new AgentRuntimeError('MODEL_NOT_FOUND', 'Summary model is unavailable');
            if (request && current.api !== request.route.api)
              throw new Error('MODEL_ROUTE_CHANGED');
            return this.withContextCapacity(
              request
                ? {
                    ...current,
                    contextWindow: request.route.contextWindow,
                    maxTokens: Math.min(
                      current.maxTokens || request.route.maxOutputTokens,
                      request.route.maxOutputTokens,
                    ),
                  }
                : current,
            );
          },
          (request) =>
            request?.settings.reserveTokens ??
            compactionBudgetFor(built.agent?.getContextWindow() ?? piModel.contextWindow)
              .reserveTokens,
          async (route, context, options) => {
            const apiKey =
              options.apiKey ?? (await this.options.authProvider.getApiKey(route.provider));
            options.signal?.throwIfAborted();
            const effectiveOptions = {
              ...options,
              ...(apiKey ? { apiKey } : {}),
              ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
            };
            return this.options.modelCalls
              ? this.options.modelCalls
                  .stream(models, route, context, effectiveOptions, {
                    sessionId: record.id,
                    workspaceId: record.workspaceId,
                    runId: built.agent?.getState().runId,
                    purpose: 'summary',
                  })
                  .result()
              : models.streamSimple(route, context, effectiveOptions).result();
          },
          {
            sessionId: record.id,
            context: (messages, signal) => {
              const context = built.agent?.getRequestContext(messages) ?? { messages: [] };
              return (
                this.options.context?.prepareSummaryPrefix?.(
                  record.id,
                  built.agent?.getMessages() ?? [],
                  context,
                  signal,
                  built.agent?.getRemoteTools() ?? [],
                ) ?? context
              );
            },
          },
        ),
      budget: this.options.context?.budget,
      observationPrune: this.options.context?.observationPrune,
    });

    const agent = new MiaoAgent({
      createAgent: this.options.createAgent,
      sessionId: record.id,
      workspaceId: record.workspaceId,
      model: record.model,
      nativeModel: piModel,
      systemPrompt,
      tools: sessionTools,
      streamFn,
      authProvider: this.options.authProvider,
      events: this.options.events,
      toolExecution: this.options.toolExecution ?? 'parallel',
      toolResultAuthority: this.options.toolResultAuthority?.(record),
      isReadOnlyPluginCall: this.options.isReadOnlyPluginCall,
      contextManager,
      resultStore: this.options.createResultStore?.(record),
      resultTextLimits: this.options.context?.resultTextLimits,
      getContextBinding: () =>
        this.options.getContextBinding?.(this.sessions.get(record.id)?.record ?? record) ?? {
          workspaceId: record.workspaceId,
          sessionId: record.id,
          agentId: record.agentId,
        },
      getContextContributions: ({ signal }) =>
        this.options.getContextContributions?.(
          this.sessions.get(record.id)?.record ?? record,
          signal,
        ) ?? [],
      getContextPolicy: () =>
        this.options.context?.summarize && !this.options.context?.policy
          ? undefined
          : {
              id: this.options.context?.policy?.id ?? 'miao.runtime.context',
              version: contextHash({
                version: 2,
                hostPolicy: this.options.context?.policy,
                budget: this.options.context?.budget,
                compaction: this.options.context?.compaction,
                contextWindow: this.options.context?.contextWindow,
                observationPrune: this.options.context?.observationPrune,
                resultTextLimits: this.options.context?.resultTextLimits,
                absoluteLimitTokens: this.options.context?.absoluteLimitTokens?.(),
                summarizer: this.options.context?.summarize ? 'host.summary' : 'miao.summary/1',
              }),
            },
      contextOptions: {
        resolveTextTokenizer: this.options.context?.resolveTextTokenizer,
        resolveRequestTokenizer: this.options.context?.resolveRequestTokenizer,
        compactionPolicy: this.options.context?.compaction,
      },
      getDynamicContext: async () => {
        const managed = this.sessions.get(record.id);
        const current = managed?.record ?? record;
        const language =
          managed?.language ?? restoredConversationLanguage(built.agent?.getMessages() ?? []);
        if (managed) managed.language = language;
        const body = (await this.options.getDynamicContext?.(current)) ?? '';
        return (
          [
            body,
            language
              ? `Response language: ${language === 'zh' ? 'Simplified Chinese' : 'English'}.`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n') || undefined
        );
      },
      onBeforeToolCall: this.options.onBeforeToolCall,
      onPluginBeforeToolCall: async (context, signal) => {
        const session = this.sessions.get(record.id)?.record ?? record;
        const decision = await this.options.onPluginBeforeToolCall?.(session, context, signal);
        if (decision?.block) return decision;
        if (
          this.options.checkpointToolCall?.({
            workspaceId: session.workspaceId,
            agentId: session.agentId ?? null,
            sessionId: session.id,
            toolCallId: context.toolCall.id,
            toolName: context.toolCall.name,
          })
        ) {
          await this.checkpointSession(session.id);
          signal?.throwIfAborted();
        }
        return decision;
      },
      onAgentEvent: async (event, signal) => {
        if (event.type === 'message_start' && event.message.role === 'user') {
          const tagged = event.message as typeof event.message & {
            miaoInputId?: string;
            miaoOwnerAnswer?: AgentOwnerAnswer;
            miaoOwnerAnswerCheckpoint?: 'confirmed' | 'unconfirmed';
          };
          if (tagged.miaoInputId) {
            const ownerAnswer =
              tagged.miaoOwnerAnswer?.kind === 'owner-answer' ? tagged.miaoOwnerAnswer : undefined;
            if (ownerAnswer) tagged.miaoOwnerAnswerCheckpoint = 'confirmed';
            try {
              await this.persistTranscript(record.id, true);
              if (!(await this.hasPersistedInput(record.id, tagged.miaoInputId)))
                throw new Error('INPUT_CHECKPOINT_MISSING');
              this.inputCheckpoints
                .get(this.inputCheckpointKey(record.id, tagged.miaoInputId))
                ?.resolve();
            } catch (error) {
              this.inputCheckpoints
                .get(this.inputCheckpointKey(record.id, tagged.miaoInputId))
                ?.reject(error);
              if (ownerAnswer) {
                tagged.miaoOwnerAnswerCheckpoint = 'unconfirmed';
                await this.inputs
                  .holdOwnerAnswerForReview(record.id, tagged.miaoInputId)
                  .catch(() => undefined);
                this.options.onOwnerAnswerCheckpointError?.(
                  record.id,
                  ownerAnswer,
                  tagged.miaoInputId,
                  'checkpoint',
                  error,
                );
              }
              throw error;
            }
            if (ownerAnswer) {
              this.persistedOwnerInputs.add(JSON.stringify([record.id, tagged.miaoInputId]));
              try {
                this.options.onOwnerAnswerObserved?.(record.id, ownerAnswer, tagged.miaoInputId);
              } catch (error) {
                this.options.onOwnerAnswerCheckpointError?.(
                  record.id,
                  ownerAnswer,
                  tagged.miaoInputId,
                  'receipt',
                  error,
                );
              }
            }
          }
        }
        await this.options.onAgentEvent?.(
          this.sessions.get(record.id)?.record ?? record,
          event,
          signal,
        );
      },
      onAfterToolCall: this.options.onAfterToolCall,
      onOwnerAnswerModelContext: (answer, inputId, runId) =>
        this.options.onOwnerAnswerModelContext?.(record.id, answer, inputId, runId),
      shouldYieldAfterTurn: () => this.options.shouldYieldAfterTurn?.(record.id) ?? false,
      beforeContextRetry: () => this.persistTranscript(record.id, true),
      canRetryContextRecovery: () => this.options.canRetryContextRecovery?.(record.id) ?? true,
      now: this.now,
      hasHostQueuedMessages: () => this.inputs.hasQueuedMessages(record.id),
      flushHostInputs: () => this.inputs.flush(record.id),
      onUserMessage: (text, images, runId, inputId) => {
        if (runId && inputId) {
          try {
            this.options.onInputObserved?.(record.id, inputId, runId);
          } catch (error) {
            this.lastPersistError = error;
          }
        }
        void this.inputs.observed(record.id, text, images, runId, inputId).catch((error) => {
          this.lastPersistError = error;
        });
      },
    });
    built.agent = agent;
    return agent;
  }

  /** Build the agent for a session record and register it. */
  private attachSession(record: MiaoAgentSession, systemPrompt?: string): ManagedSession {
    let runIdProvider: () => string = () => 'run_unknown';
    const sessionTools = this.toolsFor(record, () => runIdProvider());
    const toolNames = sessionTools.map((tool) => tool.name);
    const prompt =
      systemPrompt ??
      this.options.getSystemPrompt?.({ toolNames, session: record }) ??
      MIAO_SYSTEM_PROMPT;

    const agent = this.buildAgent(record, prompt, () => runIdProvider(), sessionTools);
    runIdProvider = () => agent.getState().runId ?? 'run_unknown';

    const managed: ManagedSession = {
      lastUsed: this.now(),
      record,
      agent,
      systemPrompt: prompt,
      promptFromToolSet: systemPrompt === undefined,
      toolsHash: toolsFingerprint(sessionTools),
      identityHash: contextHash(this.options.getPromptIdentity?.(record)),
      skillsHash: contextHash(this.options.listSkills?.(toolNames, record) ?? []),
      workflow: [],
      workflowRuns: [],
      contextStartIndex: 0,
      displayStartIndex: 0,
    };
    this.sessions.set(record.id, managed);
    return managed;
  }

  /**
   * Every tool name a session can call: the shared registry plus its own.
   *
   * Shared because three things need the same answer — the system prompt it is
   * composed against, the skills listed for it, and the tool set handed to the
   * loop — and three copies of the list is three chances for them to disagree.
   */
  private toolNamesFor(record: MiaoAgentSession, getRunId: () => string): string[] {
    return this.toolsFor(record, getRunId).map((tool) => tool.name);
  }

  private toolsFor(record: MiaoAgentSession, getRunId: () => string): AgentTool[] {
    const sessionTools = this.options.getSessionTools?.(record, getRunId) ?? [];
    const scopedFiles = new Set(
      sessionTools
        .filter((tool) =>
          ['file_search', 'file_read', 'file_list', 'file_write', 'file_edit'].includes(tool.name),
        )
        .map((tool) => tool.name),
    );
    const tools = [
      ...this.options.toolRegistry.list().filter((tool) => !scopedFiles.has(tool.name)),
      ...sessionTools,
    ];
    const store = this.options.createResultStore?.(record);

    return (this.options.resolveTools?.(record, tools) ?? tools)
      .map((tool) =>
        store && tool.name === 'file_read'
          ? withResultResourceRead(
              tool,
              store,
              () => this.sessions.get(record.id)?.agent.acceptsImages() === true,
            )
          : tool,
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) =>
        this.toolExecutionPolicy.bind(tool, {
          workspaceId: record.workspaceId,
          agentId: record.agentId ?? undefined,
          sessionId: record.id,
        }),
      );
  }

  /**
   * Re-attach a persisted session, transcript included.
   *
   * Without this, persistence would only be a backup: the conversation would
   * survive a restart but be unreachable.
   */
  /**
   * Attach a persisted session, and hand back its conversation.
   *
   * The messages come back with the session because this is the moment they
   * become readable: either the transcript is being loaded anyway (the attach
   * path) or the agent already holds them (the already-attached path). Both are
   * read from the agent rather than the store, so a session that is live reports
   * what it is actually carrying rather than the last thing written to disk —
   * the store is only saved when the agent goes idle.
   */
  async readConversation(
    sessionId: string,
    workspaceId: string,
    before?: number,
    revision?: string,
  ): Promise<MiaoConversationPage> {
    const record = await this.store.load(sessionId);
    if (!record || record.workspaceId !== workspaceId)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', 'Session unavailable');
    const cached = this.store.readConversation?.(sessionId, workspaceId, before, revision);
    if (cached) return cached;
    const transcript = await this.store.loadTranscript(sessionId);
    const terminal = canonicalizeAgentTerminalError(transcript?.terminalError);
    const state = {
      sessionId,
      status: terminal ? ('error' as const) : ('idle' as const),
      model: record.model,
      ...(terminal ? { error: terminal, runId: terminal.runId } : {}),
      usage: transcript?.usage,
      context: transcript?.context,
      updatedAt: transcript?.updatedAt ?? record.updatedAt,
    };
    const messages = await this.projectConversation(
      sessionId,
      transcript?.messages ?? [],
      transcript?.workflow,
      transcript?.workflowRuns,
      transcript?.displayStartIndex ?? 0,
    );
    if (this.store.saveConversation) {
      this.store.saveConversation(
        { session: record, state, messages },
        transcript?.updatedAt ?? record.updatedAt,
      );
      return this.store.readConversation!(sessionId, workspaceId, before, revision)!;
    }
    const end = before ?? messages.length,
      start = Math.max(0, end - 24);
    return {
      session: record,
      state,
      messages: messages.slice(start, end),
      revision: String(record.updatedAt),
      total: messages.length,
      start,
    };
  }

  /** Display reset keeps original indices so workflow and result anchors remain stable. */
  private async projectConversation(
    sessionId: string,
    messages: readonly AgentMessage[],
    workflow: readonly MiaoWorkflowStep[] | undefined,
    runs: readonly MiaoWorkflowRun[] | undefined,
    start: number,
  ): Promise<import('../foundation/contracts/index').MiaoConversationMessage[]> {
    // Capture the view before yielding. Successful tool payloads never enter
    // the display; their receipt metadata still determines each workflow step.
    const project = (source: readonly AgentMessage[]) =>
      toConversation(
        source,
        workflow,
        runs,
        this.options.isAskPending,
        this.options.getOwnerRequest
          ? (askId) => this.options.getOwnerRequest!(sessionId, askId)
          : undefined,
        start,
      );
    const hasImageRefs =
      this.options.createResultStore &&
      messages.some(
        (message) =>
          message.role === 'user' &&
          Array.isArray(message.content) &&
          message.content.some((part) => part.type === 'image' && part.reference),
      );
    let projected: ReturnType<typeof toConversation>;
    if (hasImageRefs) {
      const displayMessages = structuredClone(
        messages.map((message) =>
          message.role === 'toolResult' && !message.isError ? { ...message, content: [] } : message,
        ),
      );
      const record = await this.store.load(sessionId);
      const images = record ? this.options.createResultStore?.(record) : undefined;
      if (images?.readImage) {
        for (const message of displayMessages) {
          if (message.role !== 'user' || typeof message.content === 'string') continue;
          for (const part of message.content) {
            if (part.type !== 'image' || !part.reference) continue;
            const original = await (images.readRequestImage ?? images.readImage).call(
              images,
              part.reference,
            );
            if (!original) throw new Error('CONTEXT_IMAGE_NOT_FOUND');
            part.data = original.base64;
            part.mimeType = original.mimeType;
          }
        }
      }
      projected = project(displayMessages);
    } else projected = project(messages);
    const results = await this.store.listInlineResults(sessionId);
    return insertInlineResults(
      start > 0
        ? projected.filter(
            (message) =>
              (message.transcriptEndIndex ?? message.transcriptStartIndex ?? -1) >= start,
          )
        : projected,
      start > 0 ? results.filter((result) => result.afterTranscriptIndex >= start) : results,
    );
  }

  private readonly restoring = new Map<string, Promise<MiaoRestoredSession>>();
  private readonly modelChanges = new Map<string, Promise<void>>();
  private readonly identityChanges = new Map<string, Promise<void>>();
  async withIdentityLock<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    while (this.identityChanges.has(agentId)) await this.identityChanges.get(agentId);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.identityChanges.set(agentId, gate);
    try {
      return await operation();
    } finally {
      if (this.identityChanges.get(agentId) === gate) this.identityChanges.delete(agentId);
      release();
    }
  }
  async restoreSession(
    sessionId: AgentSessionId,
    includeConversation = true,
  ): Promise<MiaoRestoredSession> {
    const record = this.sessions.get(sessionId)?.record ?? (await this.store.load(sessionId));
    return record?.agentId
      ? this.withIdentityLock(record.agentId, () =>
          this.restoreSessionLocked(sessionId, includeConversation),
        )
      : this.restoreSessionLocked(sessionId, includeConversation);
  }
  private async restoreSessionLocked(
    sessionId: AgentSessionId,
    includeConversation: boolean,
  ): Promise<MiaoRestoredSession> {
    while (this.modelChanges.has(sessionId)) await this.modelChanges.get(sessionId);
    const pending = this.restoring.get(sessionId);
    if (pending) {
      await pending;
      return this.restoreSessionNow(sessionId, includeConversation);
    }
    const job = this.restoreSessionNow(sessionId, includeConversation);
    this.restoring.set(sessionId, job);
    try {
      return await job;
    } finally {
      if (this.restoring.get(sessionId) === job) this.restoring.delete(sessionId);
    }
  }

  private async restoreSessionNow(
    sessionId: AgentSessionId,
    includeConversation = true,
  ): Promise<MiaoRestoredSession> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.lastUsed = this.now();
      const agentState = this.getState(sessionId);
      return {
        session: existing.record,
        state: agentState,
        messages: !includeConversation
          ? []
          : await this.projectConversation(
              sessionId,
              existing.agent.getMessages(),
              existing.workflow,
              existing.workflowRuns,
              existing.displayStartIndex,
            ),
        ...(agentState.context ? { context: agentState.context } : {}),
      };
    }

    const record = await this.store.load(sessionId);
    if (!record) {
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    }
    if (!this.options.modelRegistry.hasModel(record.model)) {
      throw new AgentRuntimeError(
        'MODEL_NOT_FOUND',
        `Stored session uses an unavailable model: ${record.model.providerId}/${record.model.modelId}`,
      );
    }
    this.assertModelAllowed(record.model);

    const managed = this.attachSession(record);
    const transcript = await this.store.loadTranscript(sessionId);
    if (transcript) {
      for (const message of transcript.messages) {
        if (message.role !== 'user') continue;
        const tagged = message as typeof message & {
          miaoInputId?: string;
          miaoOwnerAnswer?: AgentOwnerAnswer;
          miaoOwnerAnswerCheckpoint?: string;
        };
        if (
          tagged.miaoInputId &&
          tagged.miaoOwnerAnswer?.kind === 'owner-answer' &&
          tagged.miaoOwnerAnswerCheckpoint === 'confirmed'
        )
          this.persistedOwnerInputs.add(JSON.stringify([sessionId, tagged.miaoInputId]));
      }
      managed.workflow = cloneWorkflow(transcript.workflow ?? []);
      managed.workflowRuns = cloneWorkflowRuns(transcript.workflowRuns ?? []);
      managed.agent.restore(
        transcript.messages,
        transcript.usage,
        canonicalizeAgentTerminalError(transcript.terminalError),
      );
      managed.contextStartIndex = transcript.contextStartIndex ?? 0;
      managed.displayStartIndex = transcript.displayStartIndex ?? 0;
      managed.agent.startContextAt(managed.contextStartIndex);
      managed.agent.restoreContextProjection(transcript.projection);
      managed.lastCompaction =
        managed.contextStartIndex > 0 ? undefined : transcript.context?.lastCompaction;
    }

    if (!includeConversation && transcript && this.store.saveConversation) {
      this.store.saveConversation(
        {
          session: record,
          state: this.getState(sessionId),
          messages: await this.projectConversation(
            sessionId,
            managed.agent.getMessages(),
            managed.workflow,
            managed.workflowRuns,
            managed.displayStartIndex,
          ),
        },
        transcript.updatedAt,
      );
    }
    this.options.events.emit({
      type: 'session-state',
      at: this.now(),
      sessionId: record.id,
      state: this.getState(record.id),
    });

    return {
      session: record,
      state: this.getState(sessionId),
      messages: !includeConversation
        ? []
        : await this.projectConversation(
            sessionId,
            managed.agent.getMessages(),
            managed.workflow,
            managed.workflowRuns,
            managed.displayStartIndex,
          ),
      ...(managed.contextStartIndex > 0
        ? { context: managed.agent.getState().context }
        : transcript?.context
          ? { context: transcript.context }
          : {}),
    };
  }

  /**
   * Branch a session into a new one.
   *
   * The fork is a *copy*, not a live link: it gets its own id, its own
   * transcript and its own accounting, so the two can diverge freely and either
   * can be deleted without affecting the other. `atMessageIndex` truncates the
   * copy, which is what makes "go back and try that turn differently" work.
   */
  async forkSession(input: {
    sessionId: AgentSessionId;
    atMessageIndex?: number;
    title?: string;
    workspaceId?: string;
    /** Internal adoption target when forking an unassigned legacy Session. */
    agentId?: string;
  }): Promise<MiaoAgentSession> {
    const source = this.sessions.get(input.sessionId) ?? undefined;
    const record = source?.record ?? (await this.store.load(input.sessionId));
    if (!record) {
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${input.sessionId}`);
    }

    const transcript =
      (await this.store.loadTranscript(input.sessionId)) ??
      (source
        ? {
            sessionId: input.sessionId,
            messages: source.agent.getMessages(),
            usage: source.agent.getUsage(),
            context: source.agent.getState().context,
            workflow: source.workflow,
            workflowRuns: source.workflowRuns,
            updatedAt: this.now(),
          }
        : undefined);

    const all = transcript?.messages ?? [];
    const cut = input.atMessageIndex ?? all.length;
    if (cut > all.length) {
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        `Cannot fork at message ${cut}: the session has ${all.length}`,
      );
    }
    const messages = all.slice(0, cut);
    const workflow = workflowForMessages(messages, transcript?.workflow ?? source?.workflow ?? []);
    const workflowRuns = (transcript?.workflowRuns ?? source?.workflowRuns ?? []).filter(
      (run) => run.userMessageIndex < messages.length && run.endMessageIndex < messages.length,
    );

    const now = this.now();
    const forked: MiaoAgentSession = {
      id: newSessionId(),
      workspaceId: input.workspaceId ?? record.workspaceId,
      agentId: input.agentId ?? record.agentId,
      model: record.model,
      title: input.title ?? (record.title ? `${record.title} (fork)` : undefined),
      createdAt: now,
      updatedAt: now,
    };

    const managed = this.attachSession(forked);
    managed.workflow = workflow;
    managed.workflowRuns = cloneWorkflowRuns(workflowRuns);
    if (messages.length > 0) {
      // Accounting is deliberately NOT inherited: it belongs to the turns that
      // produced it, and the fork has only a prefix of those.
      managed.agent.restore(messages);
    }

    await this.store.save(forked);
    await this.store.saveTranscript({
      sessionId: forked.id,
      messages,
      ...(workflow.length > 0 ? { workflow: cloneWorkflow(workflow) } : {}),
      ...(workflowRuns.length > 0 ? { workflowRuns: cloneWorkflowRuns(workflowRuns) } : {}),
      updatedAt: now,
    });

    this.options.events.emit({
      type: 'session-state',
      at: now,
      sessionId: forked.id,
      state: managed.agent.getState(),
    });
    return forked;
  }

  async createSession(input: CreateAgentSessionInput): Promise<MiaoAgentSession> {
    return input.agentId
      ? this.withIdentityLock(input.agentId, () => this.createSessionLocked(input))
      : this.createSessionLocked(input);
  }
  async createSessionForRequest(
    requestId: string,
    input: CreateAgentSessionInput,
  ): Promise<MiaoAgentSession> {
    const sessionId = `as_req_${createHash('sha256').update(requestId).digest('hex').slice(0, 40)}`;
    return input.agentId
      ? this.withIdentityLock(input.agentId, () =>
          this.createSessionLocked({ ...input, sessionId }),
        )
      : this.createSessionLocked({ ...input, sessionId });
  }
  private async createSessionLocked(input: CreateAgentSessionInput): Promise<MiaoAgentSession> {
    if (input.sessionId) {
      const existing = await this.store.load(input.sessionId);
      if (existing) {
        if (
          existing.workspaceId !== input.workspaceId ||
          existing.agentId !== (input.agentId ?? null)
        )
          throw Object.assign(new Error('SESSION_ID_CONFLICT'), { code: 'SESSION_ID_CONFLICT' });
        if (!this.sessions.has(existing.id)) await this.restoreSessionLocked(existing.id, false);
        return existing;
      }
    }
    const model = input.model ?? this.options.getDefaultModel();
    if (!this.options.modelRegistry.hasModel(model)) {
      throw new AgentRuntimeError(
        'MODEL_NOT_FOUND',
        `Model not found: ${model.providerId}/${model.modelId}`,
      );
    }
    this.assertModelAllowed(model);

    const now = this.now();
    const record: MiaoAgentSession = {
      id: input.sessionId ?? newSessionId(),
      workspaceId: input.workspaceId,
      agentId: input.agentId ?? null,
      // Reasoning is off unless the caller asks for it: a thinking model must
      // not silently add latency to ordinary tasks.
      model: { ...model, thinkingLevel: model.thinkingLevel ?? 'off' },
      title: input.title,
      createdAt: now,
      updatedAt: now,
    };
    const managed = this.attachSession(record, input.systemPrompt);
    const agent = managed.agent;
    try {
      await this.store.save(record);
    } catch (error) {
      agent.dispose();
      this.sessions.delete(record.id);
      this.inputs.delete(record.id);
      throw error;
    }

    this.options.events.emit({
      type: 'session-state',
      at: now,
      sessionId: record.id,
      state: agent.getState(),
    });
    return record;
  }

  /** Hold all loaded Sessions idle while the Host changes their shared identity binding. */
  async withIdentityMaintenance<T>(
    workspaceId: string,
    agentId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.withIdentityLock(agentId, async () => {
      const records = (await this.listSessions()).filter(
        (record) => record.workspaceId === workspaceId && record.agentId === agentId,
      );
      const loaded = records
        .map((record) => this.sessions.get(record.id))
        .filter((entry): entry is ManagedSession => Boolean(entry))
        .sort((a, b) => a.record.id.localeCompare(b.record.id));
      const lock = async (index: number): Promise<T> => {
        if (index === loaded.length) {
          const releases: Array<() => void> = [];
          try {
            for (const managed of loaded) releases.push(managed.agent.acquireModelMaintenance());
            return await operation();
          } finally {
            for (const release of releases.reverse()) release();
          }
        }
        return this.inputs.withIdleExclusive(
          loaded[index]!.record.id,
          () => lock(index + 1),
          '变更身份绑定',
        );
      };
      return lock(0);
    });
  }

  getAgent(sessionId: AgentSessionId): MiaoAgent {
    const managed = this.sessions.get(sessionId);
    if (!managed) {
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    }
    return managed.agent;
  }

  hasSession(sessionId: AgentSessionId): boolean {
    return this.sessions.has(sessionId);
  }

  /** The Host owns the atomic durable replacement. Discard the old runtime only
   * after that commit, under the same lock used by restore and input admission. */
  async retireSession<T>(
    workspaceId: string,
    agentId: string,
    sessionId: string,
    commit: () => T,
  ): Promise<T> {
    return this.withIdentityLock(agentId, async () => {
      const record = await this.store.load(sessionId);
      if (!record || record.workspaceId !== workspaceId || record.agentId !== agentId)
        throw new Error('SESSION_BINDING_MISMATCH');
      const managed = this.sessions.get(sessionId);
      if (!managed) return commit();
      return this.inputs
        .withIdleExclusive(sessionId, async () => {
          this.dropMidRun(sessionId);
          await this.transcriptWrites.get(sessionId);
          await this.waitForInlineResults(sessionId);
          const result = commit();
          managed.agent.dispose();
          this.sessions.delete(sessionId);
          return result;
        })
        .then((result) => {
          this.inputs.delete(sessionId);
          return result;
        });
    });
  }

  async destroySession(sessionId: AgentSessionId): Promise<void> {
    await this.inputs.waitForCompaction(sessionId);
    this.pendingInlineResults.delete(sessionId);
    await this.waitForInlineResults(sessionId);
    const managed = this.sessions.get(sessionId);
    if (managed) {
      managed.agent.dispose();
      this.dropMidRun(sessionId);
      this.sessions.delete(sessionId);
    }
    this.inputs.delete(sessionId);
    await this.store.delete(sessionId);
  }

  async sessionRevision(sessionId: string): Promise<number> {
    if (!this.store.revision) throw new Error('SESSION_REVISION_UNAVAILABLE');
    return this.store.revision(sessionId);
  }
  async persistedSessionSnapshot(sessionId: string): Promise<MiaoAgentSession | undefined> {
    const value = await this.store.load(sessionId);
    return value ? structuredClone(value) : undefined;
  }
  async inputJournalSnapshot(
    sessionId: string,
  ): Promise<import('./input-queue').InputJournal | undefined> {
    if (this.sessions.has(sessionId)) return this.inputs.snapshot(sessionId);
    const saved = await this.store.loadInputJournal?.(sessionId);
    return saved ? migrateInputJournal(saved) : undefined;
  }
  hasDurableInputJournal(): boolean {
    return (
      this.store.durableInputJournal === true &&
      typeof this.store.saveInputJournal === 'function' &&
      typeof this.store.loadInputJournal === 'function'
    );
  }
  hasDurableTranscripts(): boolean {
    return this.store.durableTranscripts === true;
  }
  /** Read only persisted input facts without waiting for an in-flight dispatch lock. */
  async persistedInputJournalSnapshot(
    sessionId: string,
  ): Promise<import('./input-queue').InputJournal | undefined> {
    const saved = await this.store.loadInputJournal?.(sessionId);
    return saved ? migrateInputJournal(saved) : undefined;
  }
  async resolveInputTarget(
    sessionId: string,
  ): Promise<{ sessionId: string; requestId: string | null }> {
    return this.inputs.redirect(sessionId);
  }
  async hasPendingInput(sessionId: string): Promise<boolean> {
    const journal = await this.inputJournalSnapshot(sessionId);
    return Boolean(journal && (journal.state.pending.length || journal.dispatch));
  }
  /** Release an idle Agent instance while preserving its saved conversation and result. */
  async unloadSession(
    sessionId: AgentSessionId,
    options?: { expectedInputRevision?: number; beforeRelease?: () => void },
  ): Promise<void> {
    if (!this.sessions.has(sessionId)) {
      if (options) throw new Error('SESSION_NOT_LOADED');
      return;
    }
    await this.inputs.withIdleUnload(
      sessionId,
      async () => {
        await this.waitForInlineResults(sessionId);
        options?.beforeRelease?.();
        await this.persistTranscript(sessionId, true);
        const managed = this.sessions.get(sessionId);
        if (!managed) return;
        managed.agent.dispose();
        this.dropMidRun(sessionId);
        this.sessions.delete(sessionId);
      },
      options?.expectedInputRevision,
    );
    this.inputs.delete(sessionId);
  }

  /** Clear the private task transcript before reusing a dedicated WR session for another Task. */
  async clearConversation(sessionId: AgentSessionId): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    if (managed.agent.isRunning())
      throw new AgentRuntimeError('INVALID_COMMAND', 'Cannot clear a running Session.');
    await this.waitForInlineResults(sessionId);
    await this.inputs.resetHostDeliveries(sessionId);
    this.dropMidRun(sessionId);
    managed.agent.restore([]);
    managed.agent.startContextAt(0);
    managed.workflow = [];
    managed.workflowRuns = [];
    managed.contextStartIndex = 0;
    managed.displayStartIndex = 0;
    managed.lastCompaction = undefined;
    managed.language = undefined;
    await this.persistTranscript(sessionId, true);
  }

  async renameSession(sessionId: AgentSessionId, title: string): Promise<MiaoAgentSession> {
    const renamed = await this.store.renameSession(sessionId, title);
    const managed = this.sessions.get(sessionId);
    if (managed) managed.record = renamed;
    return renamed;
  }

  /** Read one Session with the same live-over-persisted precedence as listSessions. */
  async sessionSnapshot(sessionId: AgentSessionId): Promise<MiaoAgentSession | undefined> {
    const record = this.sessions.get(sessionId)?.record ?? (await this.store.load(sessionId));
    return record ? structuredClone(record) : undefined;
  }

  /**
   * Every session the user can see: what is in memory plus what was persisted.
   *
   * Listing only the loaded sessions would make persistence invisible — a
   * restart would look like the sessions were gone even though they are on disk.
   */
  async listSessions(): Promise<MiaoAgentSession[]> {
    const byId = new Map<AgentSessionId, MiaoAgentSession>();
    for (const stored of await this.store.list()) byId.set(stored.id, stored);
    // In-memory records are the newest, so they win.
    for (const managed of this.sessions.values()) byId.set(managed.record.id, managed.record);
    return [...byId.values()].sort((left, right) => right.updatedAt - left.updatedAt);
  }

  /** The immutable identity of a currently loaded Session, for scoped live notifications. */
  liveSessionReference(
    sessionId: AgentSessionId,
  ): { workspaceId: string; agentId: string | null; sessionId: string } | undefined {
    const record = this.sessions.get(sessionId)?.record;
    return (
      record && {
        workspaceId: record.workspaceId,
        agentId: record.agentId ?? null,
        sessionId: record.id,
      }
    );
  }

  getState(sessionId: AgentSessionId): MiaoAgentState {
    const managed = this.sessions.get(sessionId);
    if (!managed)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    const raw = managed.agent.getState();
    const preparation = !managed.agent.isRunning()
      ? this.options.getPreparationError?.(sessionId)
      : undefined;
    const state: MiaoAgentState = preparation
      ? { ...raw, status: 'error', error: preparation }
      : raw;
    return managed.lastCompaction && state.context
      ? { ...state, context: { ...state.context, lastCompaction: { ...managed.lastCompaction } } }
      : state;
  }

  getRunId(sessionId: AgentSessionId): AgentRunId | undefined {
    return this.getAgent(sessionId).getState().runId;
  }

  /** Questions must checkpoint the actual provider transcript before waiting. */
  async checkpointSession(sessionId: AgentSessionId): Promise<void> {
    await this.persistTranscript(sessionId, true);
  }

  /** Rebuild a continuation, never a suspended JS stack or a prior tool action. */
  async resolveRecoveredQuestion(
    sessionId: AgentSessionId,
    toolCallId: string,
    answer: string,
  ): Promise<void> {
    await this.repairInterruptedTranscript(sessionId, { toolCallId, answer });
  }

  async repairInterruptedTranscript(
    sessionId: AgentSessionId,
    ownerAnswer?: { toolCallId: string; answer: string },
    pendingQuestions: ReadonlySet<string> = new Set(),
    recoveryTaskId?: string,
  ): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', 'The recovered question has no Session.');
    if (managed.agent.isRunning())
      throw new AgentRuntimeError('INVALID_COMMAND', 'This Session is already working.');
    const messages = managed.agent.getMessages();
    const start = ownerAnswer
      ? messages.findIndex(
          (message) =>
            message.role === 'assistant' &&
            message.content.some(
              (part) =>
                part.type === 'toolCall' &&
                part.id === ownerAnswer.toolCallId &&
                part.name === 'ask_user',
            ),
        )
      : 0;
    if (start < 0)
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The saved question checkpoint is unavailable.',
      );
    const existingResults = new Map(
      messages
        .filter((message) => message.role === 'toolResult')
        .map((message) => [message.toolCallId, message] as const),
    );
    const results = new Set(existingResults.keys());
    const replacements = new Map<
      string,
      NonNullable<Awaited<ReturnType<NonNullable<AgentManagerOptions['recoverInterruptedTool']>>>>
    >();
    const repaired: typeof messages = [];
    let contextStartIndex = managed.contextStartIndex;
    let displayStartIndex = managed.displayStartIndex;
    for (const [index, message] of messages.entries()) {
      if (
        ownerAnswer &&
        message.role === 'toolResult' &&
        message.toolCallId === ownerAnswer.toolCallId
      ) {
        repaired.push({
          ...message,
          content: [{ type: 'text', text: `The user answered “${ownerAnswer.answer}”.` }],
          details: { answer: ownerAnswer.answer },
          isError: false,
        });
        continue;
      }
      if (message.role === 'toolResult' && replacements.has(message.toolCallId)) {
        const recovered = replacements.get(message.toolCallId)!;
        repaired.push({
          ...message,
          content: recovered.content,
          details: recovered.details,
          isError: recovered.isError,
          timestamp: this.now(),
        });
        continue;
      }
      repaired.push(message);
      if (
        index < start ||
        message.role !== 'assistant' ||
        message.stopReason === 'error' ||
        message.stopReason === 'aborted'
      )
        continue;
      for (const part of message.content) {
        if (part.type !== 'toolCall') continue;
        const previous = existingResults.get(part.id);
        const details = previous?.details;
        const placeholder =
          previous?.isError === true &&
          details &&
          typeof details === 'object' &&
          details.interrupted === true &&
          details.outcome === 'unknown';
        if (results.has(part.id) && !placeholder) continue;
        const owner = part.id === ownerAnswer?.toolCallId;
        const pendingQuestion = part.name === 'ask_user' && pendingQuestions.has(part.id);
        const recovered =
          !owner && !pendingQuestion && recoveryTaskId
            ? await this.options.recoverInterruptedTool?.({
                workspaceId: managed.record.workspaceId,
                agentId: managed.record.agentId ?? null,
                sessionId,
                taskId: recoveryTaskId,
                toolCallId: part.id,
                toolName: part.name,
                args: structuredClone(part.arguments),
              })
            : null;
        if (
          recovered &&
          (!Array.isArray(recovered.content) ||
            typeof recovered.isError !== 'boolean' ||
            !recovered.content.every(
              (item) =>
                item &&
                ((item.type === 'text' && typeof item.text === 'string') ||
                  (item.type === 'image' &&
                    typeof item.data === 'string' &&
                    typeof item.mimeType === 'string')),
            ))
        )
          throw new AgentRuntimeError('INVALID_COMMAND', 'The recovered tool result is invalid.');
        if (previous) {
          if (recovered) replacements.set(part.id, recovered);
          continue;
        }
        repaired.push({
          role: 'toolResult',
          toolCallId: part.id,
          toolName: part.name,
          content: recovered?.content ?? [
            {
              type: 'text',
              text: owner
                ? `The user answered “${ownerAnswer!.answer}”.`
                : pendingQuestion
                  ? 'The question was recorded and remains pending. Do not assume an answer.'
                  : 'The previous process stopped before this operation returned a confirmed result. Inspect current state before any new action.',
            },
          ],
          details: recovered
            ? recovered.details
            : owner
              ? { answer: ownerAnswer!.answer }
              : pendingQuestion
                ? { status: 'pending', questionId: part.id }
                : { interrupted: true, outcome: 'unknown' },
          isError: recovered ? recovered.isError : !owner && !pendingQuestion,
          timestamp: this.now(),
        });
        if (index < managed.contextStartIndex) contextStartIndex++;
        if (index < managed.displayStartIndex) displayStartIndex++;
        results.add(part.id);
      }
    }
    managed.agent.restore(repaired, managed.agent.getUsage());
    managed.contextStartIndex = contextStartIndex;
    managed.displayStartIndex = displayStartIndex;
    managed.agent.startContextAt(contextStartIndex);
    await this.checkpointSession(sessionId);
  }

  /** Repair only a proven durable question whose tool result was lost during shutdown. */
  async repairNonblockingQuestions(
    sessionId: AgentSessionId,
    questionIds: ReadonlySet<string>,
  ): Promise<void> {
    if (!questionIds.size) return;
    const agent = this.getAgent(sessionId);
    if (agent.isRunning()) return;
    const messages = agent.getMessages();
    const results = new Set(
      messages
        .filter((message) => message.role === 'toolResult')
        .map((message) => message.toolCallId),
    );
    const missing = messages.some(
      (message) =>
        message.role === 'assistant' &&
        message.content.some(
          (part) =>
            part.type === 'toolCall' &&
            part.name === 'ask_user' &&
            questionIds.has(part.id) &&
            !results.has(part.id),
        ),
    );
    if (missing) await this.repairInterruptedTranscript(sessionId, undefined, questionIds);
  }

  private readonly promptOperations = new Set<Promise<void>>();
  private trackPrompt(operation: () => Promise<void>): Promise<void> {
    if (this.closing)
      return Promise.reject(
        new AgentRuntimeError('INVALID_COMMAND', 'The Agent service is shutting down.'),
      );
    const pending = Promise.resolve().then(operation);
    this.promptOperations.add(pending);
    void pending.finally(() => this.promptOperations.delete(pending)).catch(() => undefined);
    return pending;
  }

  prompt(
    sessionId: AgentSessionId,
    text: string,
    images: AgentImage[] = [],
    input?: Parameters<AgentManager['performPrompt']>[3],
  ): Promise<void> {
    return this.trackPrompt(() => this.performPrompt(sessionId, text, images, input));
  }

  promptBatch(
    sessionId: AgentSessionId,
    messages: readonly AgentQueuedInput[],
    delivery: InputDelivery,
  ): Promise<void> {
    return this.trackPrompt(() => this.performPromptBatch(sessionId, messages, delivery));
  }

  private async performPrompt(
    sessionId: AgentSessionId,
    text: string,
    images: AgentImage[] = [],
    input?: {
      delivery: 'prompt' | 'queue' | 'steer' | 'interrupt';
      inputId: string;
      source?: import('../foundation/contracts/index').AgentMessageSource;
      sender?: import('../foundation/contracts/index').AgentInputSender;
      ownerAnswer?: AgentOwnerAnswer;
      continuation?: import('../foundation/contracts/index').AgentInputContinuation;
    },
  ): Promise<void> {
    const managed = await this.preparePrompt(sessionId, text, images, input);
    this.options.events.emit({
      type: 'user-message',
      at: this.now(),
      sessionId,
      text,
      ...(input ?? {}),
      ...(images.length > 0 ? { images } : {}),
    });
    if (input?.inputId)
      await this.checkpointPromptInputs(sessionId, [input.inputId], () =>
        managed.agent.prompt(text, images, input),
      );
    else await managed.agent.prompt(text, images, input);
  }

  private async performPromptBatch(
    sessionId: AgentSessionId,
    messages: readonly AgentQueuedInput[],
    delivery: InputDelivery,
  ): Promise<void> {
    if (
      !messages.length ||
      messages.length > AGENT_INPUT_LIMITS.batch ||
      new Set(messages.map((message) => message.id)).size !== messages.length ||
      new Set(messages.map((message) => message.source ?? 'owner')).size !== 1 ||
      messages.some(
        (message) =>
          message.sessionId !== sessionId ||
          (message.source === 'agent'
            ? !AgentMessageSenderSchema.safeParse(message.sender).success
            : message.source === 'host'
              ? Boolean(message.sender) && !AgentHostSenderSchema.safeParse(message.sender).success
              : Boolean(message.sender)),
      )
    )
      throw new AgentRuntimeError('INVALID_COMMAND', 'Invalid queued input batch.');
    const frozen = structuredClone(messages);
    const first = frozen[0]!;
    const managed = await this.preparePrompt(
      sessionId,
      frozen.map((message) => message.text).join('\n\n'),
      frozen.flatMap((message) => message.images),
      { inputId: first.id, source: first.source, sender: first.sender, messages: frozen },
    );
    for (const message of frozen)
      this.options.events.emit({
        type: 'user-message',
        at: this.now(),
        sessionId,
        text: message.text,
        inputId: message.id,
        delivery,
        source: message.source,
        ...(message.sender ? { sender: message.sender } : {}),
        ...(message.ownerAnswer ? { ownerAnswer: message.ownerAnswer } : {}),
        ...(message.images.length ? { images: message.images } : {}),
      });
    await this.checkpointPromptInputs(
      sessionId,
      frozen.map((message) => message.id),
      () => managed.agent.promptBatch(frozen, delivery),
    );
  }

  private async preparePrompt(
    sessionId: AgentSessionId,
    text: string,
    images: AgentImage[],
    input?: Parameters<NonNullable<AgentManagerOptions['beforePrompt']>>[2],
  ) {
    if (this.closing)
      throw new AgentRuntimeError('INVALID_COMMAND', 'The Agent service is shutting down.');
    await this.waitForInlineResults(sessionId);
    const managed = this.sessions.get(sessionId);
    if (!managed)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    if (!managed.agent.isRunning() && this.options.shouldRepairAbandonedTools?.(sessionId)) {
      const messages = managed.agent.getMessages();
      const results = new Set(
        messages.flatMap((message) => (message.role === 'toolResult' ? [message.toolCallId] : [])),
      );
      const calls = messages.flatMap((message) =>
        message.role === 'assistant' &&
        message.stopReason !== 'error' &&
        message.stopReason !== 'aborted'
          ? message.content.filter((part) => part.type === 'toolCall')
          : [],
      );
      if (calls.some((call) => !results.has(call.id))) {
        const questions = new Set(
          calls
            .filter((call) => call.name === 'ask_user' && this.options.isAskPending?.(call.id))
            .map((call) => call.id),
        );
        await this.repairInterruptedTranscript(sessionId, undefined, questions);
      }
    }
    // Catalog edits can change an existing model's modalities without changing its id.
    // Bind the current provider model before accepting attachments or starting a new run.
    if (!managed.agent.isRunning()) this.refreshModelFor(managed, false);
    const previousLanguage =
      managed.language ?? restoredConversationLanguage(managed.agent.getMessages());
    managed.language =
      parseMiaoNotice(text) !== null
        ? previousLanguage
        : conversationLanguage(text, previousLanguage);
    this.assertImageInput(managed, images);
    await this.options.beforePrompt?.(managed.record, text, input);
    this.refreshToolsFor(managed);
    managed.record = { ...managed.record, updatedAt: this.now() };
    await this.store.save(managed.record);
    await this.waitForInlineResults(sessionId);
    if (this.closing)
      throw new AgentRuntimeError('INVALID_COMMAND', 'The Agent service is shutting down.');
    return managed;
  }

  abort(sessionId: AgentSessionId): void {
    this.getAgent(sessionId).abort();
  }

  /** Cancel the provider/tool run, then start a fresh turn in the same conversation. */
  async prepareInput(sessionId: string, held?: { identityLockHeldFor: string }) {
    const loaded = this.sessions.get(sessionId);
    if (loaded) {
      loaded.lastUsed = this.now();
      return;
    }
    const record = await this.store.load(sessionId);
    // A caller that already holds this identity lock must not wait for its own gate.
    if (held && record?.agentId === held.identityLockHeldFor)
      await this.restoreSessionLocked(sessionId, true);
    else await this.restoreSession(sessionId);
  }
  async interruptAndPrompt(
    sessionId: AgentSessionId,
    text: string,
    images: AgentImage[] = [],
  ): Promise<void> {
    await this.prepareInput(sessionId);
    await this.inputs.send({ requestId: randomUUID(), sessionId, mode: 'interrupt', text, images });
  }
  steer(sessionId: AgentSessionId, text: string, images: AgentImage[] = []): void {
    void this.inputs
      .send({ requestId: randomUUID(), sessionId, mode: 'steer', text, images }, 'host')
      .catch((error) => {
        this.lastPersistError = error;
      });
  }
  followUp(sessionId: AgentSessionId, text: string): void {
    void this.inputs
      .send({ requestId: randomUUID(), sessionId, mode: 'queue', text, images: [] }, 'host')
      .catch((error) => {
        this.lastPersistError = error;
      });
  }
  /**
   * Switch a session's model, live and on disk.
   *
   * The record is saved here as well as changed in memory: a model chosen in
   * the window is a decision about the session, and a decision that disappears
   * on the next launch is one the user has to make again.
   */
  async selectModel(input: {
    sessionId: string;
    workspaceId: string;
    agentId: string | null;
    expectedRevision: number;
    model: MiaoModelConfig;
  }): Promise<MiaoAgentSession> {
    while (this.modelChanges.has(input.sessionId)) await this.modelChanges.get(input.sessionId);
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    this.modelChanges.set(input.sessionId, gate);
    try {
      try {
        await this.restoring.get(input.sessionId);
      } catch (error) {
        if ((error as { code?: string }).code !== 'MODEL_NOT_FOUND') throw error;
      }
      const model = MiaoModelConfigSchema.parse(input.model);
      this.assertModelAllowed(model);
      const resolved = this.options.modelRegistry.resolve(model);
      if (!resolved)
        throw new AgentRuntimeError(
          'MODEL_NOT_FOUND',
          `Model not found: ${model.providerId}/${model.modelId}`,
        );
      if (model.api !== undefined && model.api !== resolved.api)
        throw Object.assign(new Error('The selected model uses a different transport.'), {
          code: 'MODEL_ROUTE_MISMATCH',
        });
      if (!this.store.updateModel)
        throw Object.assign(new Error('Durable model selection is unavailable.'), {
          code: 'SESSION_MODEL_STORAGE_UNAVAILABLE',
        });
      const apply = async (): Promise<MiaoAgentSession> => {
        const managed = this.sessions.get(input.sessionId);
        const record = managed?.record ?? (await this.store.load(input.sessionId));
        if (!record || record.workspaceId !== input.workspaceId || record.agentId !== input.agentId)
          throw Object.assign(new Error('Session identity changed.'), {
            code: 'SESSION_BINDING_MISMATCH',
          });
        const release = managed?.agent.acquireModelMaintenance();
        try {
          const saved = await this.store.updateModel!({ ...input, model, updatedAt: this.now() });
          if (managed) {
            managed.record = saved;
            managed.agent.setModel(model, this.withContextCapacity(resolved));
            this.refreshToolsFor(managed);
          }
          return structuredClone(saved);
        } finally {
          release?.();
        }
      };
      return this.sessions.has(input.sessionId)
        ? await this.inputs.withIdleExclusive(input.sessionId, apply, '切换模型')
        : await apply();
    } finally {
      if (this.modelChanges.get(input.sessionId) === gate)
        this.modelChanges.delete(input.sessionId);
      unlock();
    }
  }

  async setModel(sessionId: AgentSessionId, model: MiaoModelConfig): Promise<void> {
    if (this.store.updateModel && this.store.revision) {
      const record = this.sessions.get(sessionId)?.record ?? (await this.store.load(sessionId));
      if (!record)
        throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
      await this.selectModel({
        sessionId,
        workspaceId: record.workspaceId,
        agentId: record.agentId,
        expectedRevision: await this.store.revision(sessionId),
        model,
      });
      return;
    }
    const resolvedModel = this.options.modelRegistry.resolve(model);
    const piModel = resolvedModel ? this.withContextCapacity(resolvedModel) : undefined;
    if (!piModel) {
      throw new AgentRuntimeError(
        'MODEL_NOT_FOUND',
        `Model not found: ${model.providerId}/${model.modelId}`,
      );
    }
    this.assertModelAllowed(model);
    const managed = this.sessions.get(sessionId);
    if (!managed)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    if (managed.agent.isRunning()) {
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'Wait for the current run to finish before switching models.',
      );
    }
    managed.agent.setModel(model, piModel);
    managed.record = { ...managed.record, model, updatedAt: this.now() };
    // Browser screenshot is gated by the selected model's image input. A model
    // switch must reconcile this session's tools before its next model turn.
    this.refreshToolsFor(managed);
    await this.store.save(managed.record);
  }

  /**
   * How hard this session is asked to think, live and on disk.
   *
   * Saved for the same reason a model change is: it is a decision about the
   * session, and one that vanishes on the next launch is one the user has to
   * make again every time.
   */
  async setThinkingLevel(sessionId: AgentSessionId, level: MiaoThinkingLevel): Promise<void> {
    if (this.store.updateModel && this.store.revision) {
      const record = this.sessions.get(sessionId)?.record ?? (await this.store.load(sessionId));
      if (!record)
        throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
      await this.selectModel({
        sessionId,
        workspaceId: record.workspaceId,
        agentId: record.agentId,
        expectedRevision: await this.store.revision(sessionId),
        model: { ...record.model, thinkingLevel: level },
      });
      return;
    }
    const managed = this.sessions.get(sessionId);
    if (!managed)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    managed.agent.setThinkingLevel(level);
    managed.record = {
      ...managed.record,
      model: { ...managed.record.model, thinkingLevel: level },
      updatedAt: this.now(),
    };
    await this.store.save(managed.record);
  }

  /**
   * Fold this session's history into a summary.
   *
   * Runs to completion here rather than being marked for later: the user asked for
   * it, and an action that reports nothing until the next message reads as a no-op.
   * The events it emits while it runs (`context-compacting`, then
   * `context-compacted`) are what the UI shows.
   */
  async compactSession(
    sessionId: AgentSessionId,
    instructions?: string,
  ): Promise<import('../contracts/context').CompactionMarker | undefined> {
    return this.inputs.withIdleCompaction(sessionId, async () => {
      const managed = this.sessions.get(sessionId);
      if (!managed)
        throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
      const result = await managed.agent.compactNow(instructions);
      await this.persistTranscript(sessionId, true);
      return result;
    });
  }

  async resetContextForDebug(sessionId: AgentSessionId): Promise<MiaoAgentState> {
    return this.inputs.withIdleSession(sessionId, async () => {
      const managed = this.sessions.get(sessionId);
      if (!managed)
        throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
      await this.waitForInlineResults(sessionId);
      const previousStart = managed.contextStartIndex,
        previousDisplay = managed.displayStartIndex,
        previousCompaction = managed.lastCompaction;
      const rollback = managed.agent.resetContextForDebug();
      managed.contextStartIndex = managed.agent.getMessages().length;
      managed.displayStartIndex = managed.contextStartIndex;
      managed.lastCompaction = undefined;
      try {
        await this.persistTranscript(sessionId, true);
      } catch (error) {
        managed.contextStartIndex = previousStart;
        managed.displayStartIndex = previousDisplay;
        managed.lastCompaction = previousCompaction;
        rollback();
        throw error;
      }
      const state = this.getState(sessionId);
      this.options.events.emit({ type: 'session-state', at: this.now(), sessionId, state });
      return state;
    });
  }

  /**
   * Read-only context state for inspection. A live Session exposes its last prepared
   * view; an unloaded Session exposes only the persisted transcript projection.
   * This never restores, loads, pins or rewrites anything.
   */
  async readContextInspection(sessionId: AgentSessionId): Promise<AgentContextInspectionView> {
    const managed = this.sessions.get(sessionId);
    if (managed)
      return {
        live: {
          prepared: managed.agent.getPreparedContext() ?? null,
          state: managed.agent.getState(),
          projection: managed.agent.getContextProjection(),
          messages: managed.agent.getMessages(),
        },
      };
    const transcript = await this.store.loadTranscript(sessionId);
    return transcript
      ? {
          persisted: {
            projection: transcript.projection,
            context: transcript.context,
            updatedAt: transcript.updatedAt,
            messages: transcript.messages,
          },
        }
      : {};
  }

  /** The skills this session's tool set makes available, without their contents. */
  listSkills(sessionId: AgentSessionId): MiaoSkillInfo[] {
    const managed = this.sessions.get(sessionId);
    if (!managed)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    const toolNames = this.toolNamesFor(
      managed.record,
      () => managed.agent.getState().runId ?? 'run_unknown',
    );
    return this.options.listSkills?.(toolNames, managed.record) ?? [];
  }

  /** Reconcile session-scoped tools after a live policy/settings change. */
  refreshSessionTools(sessionId?: AgentSessionId): void {
    for (const managed of this.sessions.values()) {
      if (sessionId !== undefined && managed.record.id !== sessionId) continue;
      this.refreshToolsFor(managed);
    }
  }

  /** Apply edited provider model metadata to idle sessions without changing their selection. */
  refreshSessionModels(): void {
    for (const managed of this.sessions.values()) {
      if (!managed.agent.isRunning()) this.refreshModelFor(managed);
    }
  }

  private refreshModelFor(managed: ManagedSession, refreshTools = true): void {
    const model = this.options.modelRegistry.resolve(managed.record.model);
    if (model) managed.agent.setModel(managed.record.model, this.withContextCapacity(model));
    if (refreshTools) this.refreshToolsFor(managed);
  }

  private refreshToolsFor(managed: ManagedSession): void {
    const tools = this.toolsFor(
      managed.record,
      () => managed.agent.getState().runId ?? 'run_unknown',
    );
    const toolsHash = toolsFingerprint(tools);
    const skillsHash = contextHash(
      this.options.listSkills?.(
        tools.map((tool) => tool.name),
        managed.record,
      ) ?? [],
    );
    const identityHash = contextHash(this.options.getPromptIdentity?.(managed.record));
    const identityChanged = identityHash !== managed.identityHash;
    const toolsChanged = toolsHash !== managed.toolsHash;
    const skillsChanged = skillsHash !== managed.skillsHash;
    if (!toolsChanged) managed.agent.refreshToolExecutors(tools);
    if (!toolsChanged && !skillsChanged && !identityChanged) return;
    if (toolsChanged) managed.agent.setTools(tools);
    managed.toolsHash = toolsHash;
    managed.skillsHash = skillsHash;
    managed.identityHash = identityHash;
    if (managed.promptFromToolSet) {
      const recomposed = this.options.getSystemPrompt?.({
        toolNames: tools.map((tool) => tool.name),
        session: managed.record,
      });
      if (recomposed !== undefined) {
        managed.systemPrompt = recomposed;
        managed.agent.setSystemPrompt(recomposed);
      }
    }
    this.options.events.emit({
      type: 'context-prefix-changed',
      at: this.now(),
      sessionId: managed.record.id,
      reason: toolsChanged ? 'tools' : identityChanged ? 'identity' : 'skills',
      systemHash: contextHash(managed.agent.getSystemPrompt()),
      toolsHash,
    });
  }

  private assertImageInput(managed: ManagedSession, images: readonly AgentImage[]): void {
    if (images.length === 0) return;
    if (managed.agent.acceptsImages()) return;
    throw new AgentRuntimeAdmissionError(
      'MODEL_IMAGE_UNSUPPORTED',
      'The selected model cannot read images. Choose a model with vision support.',
    );
  }

  /** Number of sessions with a run in flight. */
  activeRuns(): number {
    let count = 0;
    for (const managed of this.sessions.values()) {
      if (managed.agent.isRunning()) count += 1;
    }
    return count;
  }

  /** A terminal presentation state alone does not prove its execution has settled. */
  hasActiveExecutions(): boolean {
    return [...this.sessions.values()].some((managed) => managed.agent.hasActiveExecution());
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  releaseIdleSessions(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    const allow = this.options.canReleaseIdleSession;
    if (!allow || this.closing || !this.hasDurableTranscripts() || !this.hasDurableInputJournal())
      return Promise.resolve();
    const work = async () => {
      for (const [id, managed] of this.sessions) {
        const idle = () =>
          !this.closing &&
          this.sessions.get(id) === managed &&
          this.now() - managed.lastUsed >= 600_000 &&
          !managed.agent.hasActiveExecution() &&
          !this.restoring.has(id) &&
          !this.modelChanges.has(id) &&
          !this.transcriptWrites.has(id) &&
          !this.pendingInlineResults.has(id) &&
          !this.inlinePublications.has(id) &&
          !this.promptOperations.size &&
          this.inputs.canReleaseIdleCache(id);
        if (!managed.record.agentId || !managed.promptFromToolSet || !idle() || !allow(id))
          continue;
        await this.withIdentityLock(managed.record.agentId, async () => {
          if (!idle()) return;
          const persisted = await this.persistedInputJournalSnapshot(id);
          if (!this.inputs.canReleaseIdleCache(id, persisted) || !idle()) return;
          // A checkpoint may yield to a new admission. Recheck before synchronously dropping anything.
          await this.persistTranscript(id, true);
          if (!idle() || !allow(id)) return;
          managed.agent.dispose();
          this.dropMidRun(id);
          this.sessions.delete(id);
          this.inputs.delete(id);
        });
      }
    };
    this.sweeping = work().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private closing = false;
  openAdmission(): void {
    this.closing = false;
    this.inputs.openAdmission();
    if (this.options.canReleaseIdleSession && !this.sweepTimer) {
      this.sweepTimer = setInterval(
        () => void this.releaseIdleSessions().catch(() => undefined),
        60_000,
      );
      this.sweepTimer.unref?.();
    }
  }
  closeAdmission(): void {
    this.closing = true;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    this.inputs.closeAdmission();
  }

  async disposeAll(): Promise<void> {
    this.closeAdmission();
    await this.sweeping?.catch(() => undefined);
    const agents = [...this.sessions.values()].map((managed) => managed.agent);
    for (const agent of agents) agent.abort();
    await Promise.all(agents.map((agent) => agent.waitForCurrentRun()));
    await Promise.allSettled([...this.promptOperations]);
    await this.inputs.drain();
    this.pendingInlineResults.clear();
    await Promise.all([...this.inlinePublications.values()]);
    // Flush before tearing agents down, so the last turn is not lost.
    await Promise.all([...this.sessions.keys()].map((id) => this.persistTranscript(id, true)));
    this.unsubscribePersist();
    for (const id of [...this.midRun.keys()]) this.dropMidRun(id);
    for (const managed of this.sessions.values()) {
      managed.agent.dispose();
    }
    this.sessions.clear();
  }
}
