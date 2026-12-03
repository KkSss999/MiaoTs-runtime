import type { AgentIdentityRecord, AgentIdentityRepository } from '../sessions/agent-identity';
import type {
  WorkspaceFileExecOperationJournal,
  WorkspaceFileExecResult,
} from '../contracts/file-exec';
import { PluginRuntime, type PluginRuntimeOptions } from '../plugins/runtime';
import type { ContextResultStore } from '../context/spill';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RunBinding } from '../contracts/identity';
import type {
  PluginReplacement,
  PluginManifest,
  PluginBindings,
  PluginVersionPin,
} from '../contracts/plugin';
import {
  combineResourceSettlements,
  settleResourceResults,
  type ExecutionResourceHost,
  type ExecutionResourceSettlement,
} from './execution-resources';
import { AGENT_COMMAND_PAYLOAD_SCHEMAS, type AgentCommandType } from './agent-commands';
import { MemoryAgentSessionStore } from '../sessions/session-store';
import { emptySessionPolicy, type SessionPolicy } from './session-policy';
import { SessionTools } from './session-tools';
import { PromptAdmission } from './prompt-admission';
import { ToolCallPolicy } from './tool-call-policy';
import { SessionHarness } from './session-harness';
import {
  ModelSystem,
  type ModelRetryPolicy as ProviderRetryPolicy,
} from '../foundation/model/index';
import {
  AgentMessageSenderSchema,
  miaoNotice,
  type FileAccessMode,
  type AgentMessageSender,
  type AgentInputContinuation,
  type AgentQueuedInput,
  type HarnessBinding,
  type HarnessTask,
  type HarnessOwnerRequest,
  type HarnessDelivery,
  type MiaoRunReport,
  type AgentRuntimeHealth,
  type AgentProviderConfig,
  type EffectiveModelConfig,
  type MiaoModelConfig,
  type MiaoModelInfo,
  type MiaoProviderInfo,
  type MiaoSettings,
  type MiaoAgentEvent,
  type AgentImage,
  type AgentSessionId,
  type MiaoAgentSession,
} from '../foundation/contracts/index';
import { withSkillResourceRead } from '../tools/local-resource-read';
import { createHtmlPresentation } from '../tools/html-presentation';
import type { HarnessCatalogDocument } from '../harness/content';
import { contextHash } from '../context/fingerprint';
import { NodeContextDiscovery } from '../context-discovery/node-filesystem';
import type { ContextDiscoveryOptions } from '../context/discovery';
import { buildContextInspection } from './context-inspection';
import type { AgentContextInspectionSnapshot } from '../contracts/agent-service';
import { KeyedSerialQueue } from './keyed-serial';
import { chooseTemporaryAgentName } from './temporary-agent-name';
import type { AgentTool, ExecutionEnv } from '../core';
import {
  fauxAssistantMessage,
  fauxThinking,
  fauxToolCall,
  type FauxProviderHandle,
  type RegisterFauxProviderOptions,
} from '../model/native/index';
import {
  AgentManager,
  type AgentManagerOptions,
  type CreateAgentSessionInput,
} from './agent-manager';
import { AgentRuntimeError, AgentRuntimeAdmissionError, toMiaoError } from '../errors/agent-errors';
import { MemoryAgentRegistry } from '../sessions/memory-agent-registry';
import { MemoryRunReportStore } from '../agents/memory-run-report-store';
import type { MiaoRunReportStore } from '../agents/run-report';
import {
  createChildLifecycleTools,
  createAgentTasksListTool,
  createTemporaryTaskDelegationTool,
  createTemporaryTaskReadReportTool,
} from '../agents/task-delegation-tools';
import { type ChildWorkHost } from './child-work-recovery';
import { createMessageParentTool, createMessageTaskTool } from '../agents/session-message-tools';
import type { ToolCallAudit } from '../agent/miao-agent';
import { MiaoAgentEventBus } from '../events/runtime-events';
import { type AgentAuthProvider } from '../model/auth-provider';
import { ModelRegistry } from '../model/model-registry';
import { ProviderRegistry } from '../model/provider-registry';
import { ToolRegistry } from '../tools/tool-registry';
import { AskRegistry } from '../tools/ask-user.tool';
import { createTestTools } from '../tools/test/test-tools';

import { MiaoModelCallJournal, type ModelCallSink } from '../model/model-call-journal';
import {
  mergeSkillCatalogue,
  skillSnapshotDigest,
  SkillRegistry,
  type MiaoSkill,
} from '../foundation/skills/index';
import { harnessIdentity, type HarnessIdentity, type HarnessPlan } from '../harness';
import { HarnessCoordinator } from '../harness/coordinator';
import type { HarnessDeliveryAuthority, HarnessRuntimeAuthority } from '../harness/authority';
import { InMemoryHarnessStore } from '../harness/in-memory-store';
import { allHarnessRecords, type HarnessStore } from '../harness/store';
import { recoveryOperations } from '../harness/diagnostics';
import { HarnessReportDelivery } from '../harness/domains/report-delivery';
import { FileScope } from './file-scope';
import { SkillCatalogue } from './skill-catalogue';
import { emptyApplicationDomain, type AgentApplicationDomain } from './application-domain';
import { ChildWork } from './child-work';
import { AgentMessages } from './agent-messages';
import { emptySessionDomain, type SessionDomain } from './session-domain';
import { ModelAccess } from './model-access';
import { createModelStack, type ModelStack } from './model-stack';
import { resolveStreamTimeouts } from './stream-timeouts';
import { resolveDefaultModel } from './default-model';
import type { DevInspection } from './dev-commands';

import { RecoveryScheduler } from './recovery-scheduler';
import {
  childReplyHint,
  parentReplyHint,
  temporaryTaskBrief,
  temporaryTaskReport,
  temporaryTaskReportSummary,
} from './child-notices';
import { HarnessVersionUseLedger, versionUsers } from '../harness/version-use-ledger';

import { createOfferedSkillReader } from '../tools/skills/skill-resource';
import type { SkillProvider } from '../foundation/skills/provider';

export interface AgentRuntimeOptions {
  /** Host observer for input identity at the model execution boundary. */
  onInputObserved?: AgentManagerOptions['onInputObserved'];
  /** Host authority for starting an already-admitted queued turn. */
  canAutoDispatch?: AgentManagerOptions['canAutoDispatch'];
  checkpointToolCall?: AgentManagerOptions['checkpointToolCall'];
  recoverInterruptedTool?: AgentManagerOptions['recoverInterruptedTool'];
  /** Host-assembled model capabilities. Standalone kernels may use the in-memory defaults. */
  modelStack?: ModelStack;
  createAgent?: AgentManagerOptions['createAgent'];
  /** Consumer-supplied Harness catalog; called only when pinning a new task. */
  harnessContent?: () => HarnessCatalogDocument;
  harnessAssembly?: import('../harness/compose').HarnessAssemblyContribution;
  /** Consumer replacement for the default global self-awareness and native-tool instructions. */
  baseInstructions?: string;
  /** Explicit optional content modules; the basic Agent has no mandatory skills or memory entry. */
  skills?: readonly import('../foundation/skills/index').MiaoSkill[];
  /** Optional, ordered sources for consumer-owned Skills. */
  skillProviders?: readonly SkillProvider[];
  canReleaseIdleSession?: (sessionId: string) => boolean;
  modelCallSink?: ModelCallSink;
  env?: NodeJS.ProcessEnv;
  /** Register the native deterministic faux provider (test mode). */
  faux?: boolean;
  fauxOptions?: RegisterFauxProviderOptions;
  /** Register the miao_test_* tools (development / test only). */
  includeTestTools?: boolean;
  /** Main has an available workspace resource library. */
  resourceTools?: boolean;
  /** Explicit Host-selected HTML publication; absent from ordinary sessions. */
  optionalTools?: boolean;
  /** Offered only when Main has an OS-enforced terminal backend. */
  terminalTools?: boolean;
  /** Initial model catalog (the SQLite model library's effective config). */
  modelCatalog?: readonly EffectiveModelConfig[];
  defaultModel?: MiaoModelConfig;
  toolExecution?: 'parallel' | 'sequential';
  authProvider?: AgentAuthProvider;
  onBeforeToolCall?: (audit: ToolCallAudit) => { block?: boolean; reason?: string } | undefined;
  onAfterToolCall?: (audit: ToolCallAudit) => void;
  /** Context-management overrides. Tests inject a summarizer to stay offline. */
  context?: AgentManagerOptions['context'] & { discovery?: ContextDiscoveryOptions };
  /**
   * Enables Host-owned file tools.
   *
   * `createEnv` builds the environment for a scope root; the root arrives with
   * the settings Main pushes, so the runtime never holds a path of its own.
   * Containment lives inside that environment — this package cannot import
   * `node:fs`, so the tools have no other way to reach a file.
   */
  createContextResultStore?: AgentManagerOptions['createResultStore'];
  /** Host projection of Session image attachments, executed where the transcript lives. */
  projectSessionImageReferences?: AgentManagerOptions['projectSessionImageReferences'];
  files?: {
    createEnv(
      scopeRoot: string,
      workspaceId?: string,
      authorized?: (write: boolean) => boolean,
    ): ExecutionEnv | undefined;
    /** Defaults to the `fileAccess` setting, then to `read-write`. */
    access?: FileAccessMode;
  };
  /** Session/transcript persistence. Defaults to in-memory. */
  store?: AgentManagerOptions['store'];
  /** Durable work state; injected by the host, separate from legacy transcripts. */
  harnessStore?: HarnessStore;
  /** Host-owned Task/Execution authority. When present, no reference coordinator is created. */
  harness?: HarnessRuntimeAuthority;
  /** Host-owned delivery outbox. When present, the reference outbox is not created. */
  deliveries?: HarnessDeliveryAuthority;
  /**
   * When `'host'`, the consuming host owns the single Harness authority and must explicitly
   * provide `harness`, `deliveries` and `harnessContent` (or `harnessAssembly.catalog`);
   * implicit fallback to the reference coordinator, delivery outbox or default content is rejected.
   */
  harnessAuthorityMode?: 'host' | 'reference';
  /** Desktop applies its settings before any saved work may start. */
  harnessRecoveryRequiresSettings?: boolean;
  /** Development builds only: Main asks for the dev inspection surface. Packaged builds never do. */
  devCommands?: boolean;
  includeControlTools?: boolean;
  /** Publish owner questions independently of the model loop, retaining a durable answer channel. */
  nonblockingOwnerQuestions?: boolean;
  /** The Host alone decides whether an authenticated input may continue an existing Task. */
  authorizeInputContinuation?: (input: {
    target: { workspaceId: string; agentId: string; sessionId: string };
    sender: AgentMessageSender;
    continuation: AgentInputContinuation;
    text: string;
    phase: 'enqueue' | 'admit';
    inputId?: string;
  }) => void | Promise<void>;
  /** Explicit Host migration for a previously pinned plugin set; the Host records the change. */
  adoptPluginUpgrade?: (input: {
    taskId: string;
    expected: readonly PluginVersionPin[];
    adopted: readonly PluginVersionPin[];
  }) => boolean;
  /** Host-owned, argument-aware read classification for multiplexed plugin tools. */
  isReadOnlyPluginCall?: (audit: ToolCallAudit) => boolean;
  onOwnerAnswerTrace?: (info: {
    phase:
      | 'question-created'
      | 'answer-accepted'
      | 'delivery-started'
      | 'input-admitted'
      | 'transcript-recorded'
      | 'model-context-prepared'
      | 'delivery-failed';
    workspaceId: string;
    sessionId: string;
    taskId: string;
    requestId: string;
    toolCallId: string;
    inputId?: string;
    runId?: string;
    executionId?: string;
    attempt?: number;
    code?: string;
  }) => void;
  onOwnerAnswerRecoveryError?: (info: {
    workspaceId: string;
    sessionId: string;
    taskId: string;
    requestId: string;
    code: string;
    operations:
      | readonly {
          type: string;
          executionId: string | null;
          invocationId: string | null;
          toolName: string | null;
          effect: string | null;
        }[]
      | null;
  }) => void;
  pluginAuthorize?: PluginRuntimeOptions<MiaoAgentSession>['authorize'];
  /** Host verifies plugin effect receipts against its own durable operation authority. */
  pluginEffectVerifier?: PluginRuntimeOptions<MiaoAgentSession>['verifyEffect'];
  /** Receives isolated plugin observer failures; they never rewrite a tool result or stop a run. */
  pluginEventError?: PluginRuntimeOptions<MiaoAgentSession>['onEventError'];
  toolResultAuthority?: AgentManagerOptions['toolResultAuthority'];
  legacyDevInspection?: (runtime: AgentRuntime) => DevInspection;
  /** Durable Agent identities. Defaults to a per-runtime in-memory registry. */
  agentRegistry?: AgentIdentityRepository;
  /** Durable delegated task outcomes. */
  runReports?: MiaoRunReportStore;
  /** Provider retry budget used until Main pushes settings. */
  retry?: Partial<ProviderRetryPolicy>;
  /** Transport override, forwarded to the native model adapters. */
  fetch?: AgentManagerOptions['fetch'];
  /** HTTP request timeout (connection establishment). */
  httpTimeoutMs?: number;
  /** Stream inactivity timeout (time between events after connection). */
  streamIdleTimeoutMs?: number;
  /** Total timeout including all retries. */
  totalStreamTimeoutMs?: number;
  now?: () => number;
}

export interface AgentCommandResultMap {
  'create-session': unknown;
  'task-delegate': { taskId: string; sessionId: string };
  'destroy-session': void;
  prompt: void;
  abort: void;
  steer: void;
  'follow-up': void;
  'set-model': void;
  'set-thinking-level': void;
  'get-state': unknown;
  'list-sessions': unknown;
  'list-models': MiaoModelInfo[];
  'list-providers': MiaoProviderInfo[];
  health: AgentRuntimeHealth;
  shutdown: void;
  'test-set-faux-responses': void;
  'apply-model-catalog': void;
}

/** Internal Main-to-Runtime handoff. Main must supply these only after validating its active Harness task. */
/**
 * The Agent Runtime kernel.
 *
 * Owns provider/model/tool registries, credentials, session manager and the
 * typed command surface. It has no knowledge of Electron — the utility-process
 * entry and tests both drive it through `execute()`.
 */
/** How much of a temporary Miao's final words travel in one message to its parent. */
const TEMPORARY_REPORT_LIMIT = 12_000;

/**
 * The conclusion a parent reads for a finished child task.
 *
 * `cancelTask` keeps whatever result the task had, so a child stopped before it delivered one has
 * an empty string. Handing that to the parent as `summary` reads like a lost report; say what is
 * actually true — nothing was delivered — instead of inventing a business conclusion.
 */
export function temporaryReportSummary(task: { result: string; status: string }): string {
  if (task.result) return task.result.slice(0, TEMPORARY_REPORT_LIMIT);
  return task.status === 'cancelled'
    ? 'The child work was stopped before it delivered a final report.'
    : 'The child work ended without delivering a final report.';
}

/**
 * Checkpoint keys a Host application may write through the session-work port. Every other key in a
 * Task checkpoint describes execution, activation, input or child-work ownership and is written by
 * the Runtime and the Harness alone.
 */
const APPLICATION_CHECKPOINT_KEYS: ReadonlySet<string> = new Set([
  'onboarding',
  'reportIds',
  'workReport',
  'domainCompletion',
]);

/** The Host assignment binding a private work Task may carry; written only when that Task starts. */
const HOST_TASK_BINDING_KEYS: ReadonlySet<string> = new Set(['routineWorkBinding']);

interface TemporaryTaskSessionInput {
  workspaceId: string;
  parentAgentId: string;
  taskId: string;
  parentTaskId: string | null;
  rootTaskId: string;
  parentSessionId: string;
  requestId: string;
  source: 'agent' | 'user' | 'host';
  title: string;
  name?: string;
  model: MiaoAgentSession['model'];
}

export class AgentRuntime {
  readonly events = new MiaoAgentEventBus();
  readonly tools = new ToolRegistry();
  readonly providers: ProviderRegistry;
  readonly auth: AgentAuthProvider;
  readonly models: ModelRegistry;
  /** The tools the last assembled session was offered. Empty until one exists. */
  private readonly sessionTools: SessionTools;
  readonly manager: AgentManager;
  readonly agents: AgentIdentityRepository;
  readonly runReports: MiaoRunReportStore;
  private readonly sessionCreations = new Map<string, Promise<MiaoAgentSession>>();
  private readonly temporaryNames = new KeyedSerialQueue<string>();
  private readonly childLifecycle = new KeyedSerialQueue<string>();
  private readonly temporaryTaskCreations = new Map<
    string,
    {
      fingerprint: string;
      promise: Promise<{ taskId: string; sessionId: string; status: HarnessTask['status'] }>;
    }
  >();
  /** Active WR tool authority is installed only by the internal Host handoff below. */
  private sessionDomain: SessionDomain = emptySessionDomain;
  private application: AgentApplicationDomain = emptyApplicationDomain;
  private sessionPolicy: SessionPolicy = emptySessionPolicy;
  /** Main-authorized current task; payload ids never populate this map. */
  private readonly managementTools = new Map<string, AgentTool[]>();
  private readonly harnessBindings = new Map<string, HarnessIdentity>();
  private readonly sessionHarness: SessionHarness;
  private readonly contextDiscovery?: NodeContextDiscovery;
  private readonly fileScope: FileScope;
  private readonly skillCatalogue: SkillCatalogue;
  /** Owner-command capability; never part of a model tool list. */
  /** Sessions of store Agents, which are offered the Store data registration tools. */
  private readonly identitySessions = new Set<string>();
  private readonly childWork: ChildWork;
  private readonly messages: AgentMessages;
  /** `ask_user` cards waiting for the user. */
  readonly asks: AskRegistry;
  readonly harness: HarnessRuntimeAuthority;
  readonly deliveries: HarnessDeliveryAuthority;
  private readonly deliveryInFlight = new Set<string>();
  /**
   * One report notice at a time per Session. Live reports, the startup sweep and
   * the idle sweep all reach `deliverReport`; without this they can prompt the
   * same idle Agent together and the runtime rejects the second prompt.
   */
  private readonly deliveryChains = new KeyedSerialQueue<string>();
  private readonly queuedTaskResumes = new Map<string, Promise<void>>();
  private readonly ownerAnswerAttempts = new Map<string, number>();
  private readonly sessionContinuations = new Map<
    string,
    { taskId: string; promise: Promise<void> }
  >();
  private readonly publishedOwnerRevisions = new Map<string, number>();
  readonly modelCalls: MiaoModelCallJournal;
  /** Generic model engine (canonical codec, retry, usage, journal) over the injected transport. */
  readonly modelSystem: ModelSystem;
  readonly skills = new SkillRegistry();
  readonly faux: boolean;

  private modelAccess!: ModelAccess;
  private readonly modelCatalog: Pick<
    ModelStack,
    'applyModelCatalog' | 'applyProviderCatalog' | 'onProvidersChanged'
  >;
  private readonly startedAt: number;
  private readonly now: () => number;
  private fauxHandle: FauxProviderHandle | null = null;
  /** Settings pushed by Main; the runtime never reads them itself. */
  private appliedSettings?: MiaoSettings;
  readonly plugins: PluginRuntime<MiaoAgentSession>;
  private readonly contextStores = new Map<string, ContextResultStore>();
  private serviceGeneration: string | number = randomUUID();
  private readonly executionResources = new Set<ExecutionResourceHost>();
  private readonly invocationContext = new AsyncLocalStorage<{
    callId: string;
    binding: RunBinding;
    generation: string | number;
  }>();
  private disposed = false;
  private disposal?: Promise<void>;
  private readonly recovery: RecoveryScheduler;
  /** Null in a packaged build: no developer command exists on this runtime. */
  readonly devInspection: DevInspection | null;

  private readonly toolCallPolicy: ToolCallPolicy;
  private readonly promptAdmission: PromptAdmission;
  private readonly publishedTaskRevisions = new Map<string, number>();

  constructor(
    private readonly options: AgentRuntimeOptions = {},
    composition: { nativeFileReadOwnedByApplication?: boolean } = {},
  ) {
    for (const key of ['browserTools', 'hostBridge', 'memoryFiles'] as const) {
      if (key in options)
        throw new AgentRuntimeError(
          'HARNESS_CONFIGURATION_ERROR',
          `Unknown AgentRuntime option: ${key}`,
        );
    }
    if ('jev' in options)
      throw new AgentRuntimeError(
        'HARNESS_CONFIGURATION_ERROR',
        'The legacy JEV runtime option was not wired; install a Host-owned decision adapter instead.',
      );
    const sessionStore = options.store ?? new MemoryAgentSessionStore();
    const env = options.env ?? process.env;
    this.faux = options.faux ?? env.MIAO_AGENT_FAUX === '1';
    this.now = options.now ?? (() => Date.now());
    if (Boolean(options.harness) !== Boolean(options.deliveries)) {
      throw new AgentRuntimeError(
        'HARNESS_CONFIGURATION_ERROR',
        'Host-owned Harness authority requires both harness and deliveries to be provided together.',
      );
    }
    if (options.harnessAuthorityMode === 'host') {
      if (!options.harness || !options.deliveries) {
        throw new AgentRuntimeError(
          'HARNESS_CONFIGURATION_ERROR',
          'Host-owned Harness authority mode requires explicit harness and deliveries authorities.',
        );
      }
      if (!options.harnessContent && !options.harnessAssembly?.catalog) {
        throw new AgentRuntimeError(
          'HARNESS_CONFIGURATION_ERROR',
          'Host-owned Harness authority mode requires explicit harnessContent or harnessAssembly.catalog.',
        );
      }
    }
    this.harness =
      options.harness ??
      new HarnessCoordinator(
        options.harnessStore ?? new InMemoryHarnessStore(),
        this.now,
        options.isReadOnlyPluginCall,
      );
    this.harness.recover();
    this.deliveries = options.deliveries ?? new HarnessReportDelivery(this.harness.store, this.now);
    this.deliveries.recover();
    this.events.setEnricher((event) => {
      const enriched = this.harness.observe(event);
      if (enriched.type !== 'harness-task' && 'taskId' in enriched && enriched.taskId) {
        const task = this.harness.store.get('task', enriched.taskId);
        if (task && this.publishedTaskRevisions.get(task.id) !== task.revision) {
          this.publishedTaskRevisions.set(task.id, task.revision);
          this.events.emit({ type: 'harness-task', at: this.now(), task });
        }
      }
      return enriched;
    });
    this.asks = new AskRegistry({
      store: this.harness.store,
      ownerRequests: {
        put: (record, expectedRevision) => this.harness.putOwnerRequest(record, expectedRevision),
        transaction: (work) => this.harness.transaction(work),
      },
      now: this.now,
      context: (sessionId) => this.harness.context(sessionId),
      checkpoint: (sessionId) => this.manager.checkpointSession(sessionId),
      validateAnswer: (request, answer) => this.application.validateAskAnswer(request, answer),
      onRecoveryAnswered: (request) => this.resumeOwnerRequest(request),
      onRecoveryError: (request, error) => {
        const code =
          error &&
          typeof error === 'object' &&
          'code' in error &&
          typeof error.code === 'string' &&
          /^[A-Z][A-Z0-9_]{1,100}$/.test(error.code)
            ? error.code
            : 'OWNER_ANSWER_DELIVERY_FAILED';
        let operations: NonNullable<
          Parameters<
            NonNullable<AgentRuntimeOptions['onOwnerAnswerRecoveryError']>
          >[0]['operations']
        > | null = null;
        try {
          operations = recoveryOperations(this.harness.store, request.workspaceId, request.taskId);
        } catch {
          /* Recovery diagnostics must not mask the original failure. */
        }
        this.options.onOwnerAnswerRecoveryError?.({
          workspaceId: request.workspaceId,
          sessionId: request.sessionId,
          taskId: request.taskId,
          requestId: request.id,
          code,
          operations,
        });
        this.traceOwnerAnswer(request, 'delivery-failed', { code });
      },
      onChanged: (request) => this.onOwnerRequest(request),
      canAnswer: (request) => {
        const task = this.harness.store.get('task', request.taskId);
        return (
          !this.disposed && !!task && !['succeeded', 'failed', 'cancelled'].includes(task.status)
        );
      },
    });
    this.startedAt = this.now();
    this.recovery = new RecoveryScheduler({
      pass: () => this.performHarnessRecovery(),
      disposed: () => this.disposed,
      ready: () => !this.options.harnessRecoveryRequiresSettings || !!this.appliedSettings,
      due: () => {
        void this.recoverHarness().catch(() => undefined);
      },
    });
    // Model stack assembly lives in its own module: credentials, call journal, provider
    // registry, model registry, transport hooks. What stays here is the journal's attribution
    // to a Task and the publication of model-call events.
    const stack =
      options.modelStack ??
      createModelStack({
        env,
        now: this.now,
        fetch: options.fetch,
        retry: options.retry,
        modelCatalog: options.modelCatalog,
        faux: this.faux,
        fauxOptions: options.fauxOptions,
        sink: options.modelCallSink,
        authProvider: options.authProvider,
        enrich: (scope) => this.modelCallAttribution(scope),
        emit: (record) => this.publishModelCall(record),
      });
    this.providers = stack.providers;
    this.auth = stack.auth;
    this.modelCalls = stack.modelCalls;
    this.modelSystem = stack.modelSystem;
    this.models = stack.models;
    this.modelAccess = stack.modelAccess;
    this.modelCatalog = stack;
    this.fauxHandle = stack.fauxHandle as typeof this.fauxHandle;

    this.agents = options.agentRegistry ?? new MemoryAgentRegistry(sessionStore);
    this.runReports = options.runReports ?? new MemoryRunReportStore();

    if (options.includeTestTools ?? this.faux) {
      this.tools.registerAll(createTestTools());
    }

    // File tools cannot be registered yet: the scope arrives with the settings.
    // `reconcileFileTools` runs on every `apply-settings`.

    // Registered up front; each skill is *listed* — never inlined — and only when
    // the tools it teaches are part of the session's tool set.
    this.skills.registerAll(options.skills ?? []);
    const hasSkillSources = () =>
      this.skills.list().length > 0 || (this.options.skillProviders?.length ?? 0) > 0;
    if (hasSkillSources() && !composition.nativeFileReadOwnedByApplication)
      this.tools.register(withSkillResourceRead(undefined, createOfferedSkillReader(this.skills)));

    this.contextDiscovery = options.context?.discovery
      ? new NodeContextDiscovery(options.context.discovery)
      : undefined;
    this.sessionHarness = new SessionHarness({
      harness: this.harness,
      skills: this.skills,
      extraContextIds: () => this.plugins?.contextIds() ?? [],
      content: options.harnessContent,
      assembly: options.harnessAssembly,
      baseInstructions: options.baseInstructions,
      ...(this.contextDiscovery
        ? {
            discoverContextSources: (task: HarnessTask) =>
              this.contextDiscovery!.discover({
                workspaceId: task.workspaceId,
                sessionId: task.sessionId,
                agentId: task.agentId,
                scopeRoot: this.appliedSettings?.scopeRoot,
              }),
          }
        : {}),
      hasSkillSources,
      scopeRoot: () => this.appliedSettings?.scopeRoot,
      identity: (session) => this.harnessBindings.get(session.id) ?? harnessIdentity(session),
      canSeeImages: (session) =>
        this.manager?.hasSession(session.id)
          ? this.manager.getAgent(session.id).acceptsImages()
          : this.models.resolve(session.model)?.input.includes('image') === true,
      limitations: (names, images, workspaceId) =>
        this.sessionLimitations(names, images, workspaceId),
      isResearch: (sessionId) => this.sessionPolicy.isolated(sessionId),
      researchToolAllowed: (name, args) => this.sessionPolicy.allowsTool(name, args),
      childSummary: (sessionId, workspaceId) => this.childWorkSummary(sessionId, workspaceId),
      childRelation: (sessionId) => this.childWorkRelation(sessionId),
      discoverSkills: (binding) => this.discoverWorkspaceSkills(binding),
      adoptSkill: (session, skill) => this.adoptTaskSkill(session, skill),
      preparationFailed: (sessionId, error) => {
        if (this.manager.hasSession(sessionId))
          this.events.emit({
            type: 'session-state',
            at: this.now(),
            sessionId,
            state: {
              ...this.manager.getState(sessionId),
              status: 'error',
              error: { code: error.code, message: error.message, details: error.details },
            },
          });
      },
      allowUnofficialTools: this.faux,
      disposed: () => this.disposed,
      now: this.now,
    });
    this.sessionHarness.contexts.register({
      id: 'workspace',
      version: 1,
      description: 'Current Host workspace and Store binding',
      read: (session) => {
        const binding = this.harnessBindings.get(session.id) ?? harnessIdentity(session);
        return `Authorized workspace: ${session.workspaceId}; Agent: ${binding.agentId ?? 'none'}; Store: ${binding.storeId ?? 'none'}. Current working root: ${this.appliedSettings?.scopeRoot ?? 'unavailable'}. This is live Host context, not a permission grant.`;
      },
    });
    this.sessionHarness.contexts.register({
      id: 'task-state',
      version: 1,
      description: 'Current durable task and child wait state',
      read: (session) => this.harness.describe(session.id).slice(0, 4096),
    });
    this.sessionHarness.contexts.register({
      id: 'pending-reports',
      version: 1,
      description: 'Completed run reports for the bound manager',
      read: (session) => {
        if (this.harnessBindings.get(session.id)?.role !== 'manager') return '';
        const available = this.runReports
          .list({ workspaceId: session.workspaceId, limit: 100 })
          .filter(
            (run) =>
              run.requestedByAgentId === session.agentId &&
              ['succeeded', 'failed', 'cancelled'].includes(run.status),
          )
          .slice(0, 5);
        return available.length
          ? `Reports available for this manager: ${available.map((run) => `${run.runId} (${run.status})`).join(', ')}. Use agent_run_read_report to read a detailed report before making claims about that work.`
          : '';
      },
    });
    this.plugins = new PluginRuntime({
      tools: this.tools,
      contexts: this.sessionHarness.contexts,
      invocation: (callId) => this.getInvocation(callId),
      contextInvocation: (session) => ({
        binding: this.getExecutionBinding(session.id),
        generation: this.serviceGeneration,
      }),
      authorize:
        options.pluginAuthorize ??
        (async (input) => {
          if (input.required.length) throw new Error('PLUGIN_CAPABILITY_AUTHORITY_UNAVAILABLE');
          return [];
        }),
      beforeReplace: (pluginId) => this.assertPluginReplaceAllowed(pluginId),
      onEventError: options.pluginEventError,
      verifyEffect: options.pluginEffectVerifier,
    });

    this.toolCallPolicy = new ToolCallPolicy({
      harness: this.harness,
      plan: (sessionId) => this.sessionHarness.plan(sessionId),
      isResearch: (sessionId) => this.sessionPolicy.isolated(sessionId),
      researchToolAllowed: (name, args) => this.sessionPolicy.allowsTool(name, args),
      allowUnofficialTools: this.faux,
      onBefore: options.onBeforeToolCall,
      onAfter: options.onAfterToolCall,
    });
    this.promptAdmission = new PromptAdmission({
      harness: this.harness,
      isUnloaded: (id) => this.isChildWorkUnloaded(id),
      parentSession: (id) => this.childWorkParent(id)?.parentSessionId,
      prepareIdentity: async (session) => {
        if (session.agentId) {
          const identity = await this.agents.get(session.agentId);
          if (
            !identity ||
            identity.workspaceId !== session.workspaceId ||
            identity.status !== 'active'
          )
            throw new AgentRuntimeAdmissionError(
              'INVALID_COMMAND',
              'The Session identity is unavailable.',
            );
        }
        await this.installManagementTools(session, false);
      },
      temporaryBinding: (id) => this.temporaryTaskBindingForSession(id),
      assertTemporary: (id, taskId, parentId) =>
        this.assertTemporaryTaskAdmission(id, taskId, parentId),
      assertChild: (id, taskId, sender) => this.assertChildMessageAdmission(id, taskId, sender),
      admitChild: (session, sender, inputId, text) =>
        this.admitChildMessage(session, sender, inputId, text),
      admitAgent: (session, sender) => this.admitAgentMessage(session, sender),
      admitAgentBatch: (session, messages) => this.admitAgentBatch(session, messages),
      admitContinuation: async (session, input, text) => {
        if (
          !session.agentId ||
          input.source !== 'agent' ||
          !input.sender ||
          !('agentId' in input.sender) ||
          !input.continuation
        )
          throw new AgentRuntimeAdmissionError(
            'INVALID_COMMAND',
            'An authenticated Task continuation is required.',
          );
        const target = {
          workspaceId: session.workspaceId,
          agentId: session.agentId,
          sessionId: session.id,
        };
        const interrupted =
          this.harness.store.get('task', input.continuation.taskId)?.status === 'interrupted';
        await this.authorizeInputContinuation(
          target,
          input.sender,
          input.continuation,
          'admit',
          text,
          input.inputId,
        );
        if (interrupted)
          await this.manager.repairInterruptedTranscript(
            session.id,
            undefined,
            undefined,
            input.continuation.taskId,
          );
        const task = this.harness.store.get('task', input.continuation.taskId);
        if (
          !task ||
          task.workspaceId !== target.workspaceId ||
          task.agentId !== target.agentId ||
          task.sessionId !== target.sessionId ||
          task.status !== 'queued' ||
          this.harness.currentTask(session.id)?.id !== task.id
        )
          throw new AgentRuntimeAdmissionError(
            'INVALID_COMMAND',
            'The Host did not admit the exact continuation Task.',
          );
        return task;
      },
      associateInputs: async (sessionId, inputIds, taskId) => {
        await this.manager.inputs.associateDispatched(sessionId, inputIds, taskId);
      },
      isHostWork: (id) => this.sessionDomain.has(id),
      binding: (session) => this.workBinding(session),
      prepare: (task) => this.prepareTaskHarness(task),
    });
    this.sessionTools = new SessionTools({
      roleTools: (session, runId) => this.roleTools(session, runId),
      canSeeImages: (session) =>
        this.manager?.hasSession(session.id)
          ? this.manager.getAgent(session.id).acceptsImages()
          : this.models.resolve(session.model)?.input.includes('image') === true,
      resultStore: (session) => this.contextResultStore(session),
    });
    this.manager = new AgentManager({
      canReleaseIdleSession: options.canReleaseIdleSession,
      createAgent: options.createAgent,
      onInputObserved: options.onInputObserved,
      canAutoDispatch: (session) =>
        !this.sessionContinuations.has(session.id) && (options.canAutoDispatch?.(session) ?? true),
      canRetryContextRecovery: (sessionId) => {
        const task = this.harness.currentTask(sessionId);
        return !task || this.harness.unresolvedEffects(task.id).length === 0;
      },
      shouldRepairAbandonedTools: (sessionId) => {
        const task = this.harness.currentTask(sessionId);
        return !!task && ['succeeded', 'cancelled', 'failed'].includes(task.status);
      },
      checkpointToolCall: options.checkpointToolCall,
      recoverInterruptedTool: options.recoverInterruptedTool,
      modelCalls: this.modelCalls,
      events: this.events,
      onOwnerAnswerObserved: (sessionId, answer, inputId) => {
        const request = this.harness.store.get('owner_request', answer.requestId);
        if (!request || request.sessionId !== sessionId || request.toolCallId !== answer.toolCallId)
          return;
        this.asks.observed(sessionId, answer.requestId, answer.toolCallId);
        this.traceOwnerAnswer(request, 'transcript-recorded', { inputId });
      },
      onOwnerAnswerModelContext: (sessionId, answer, inputId, runId) => {
        const request = this.harness.store.get('owner_request', answer.requestId);
        if (request && request.sessionId === sessionId && request.toolCallId === answer.toolCallId)
          this.traceOwnerAnswer(request, 'model-context-prepared', {
            inputId,
            ...(runId ? { runId } : {}),
            ...(this.harness.context(sessionId)?.executionId
              ? { executionId: this.harness.context(sessionId)!.executionId }
              : {}),
          });
      },
      onOwnerAnswerCheckpointError: (sessionId, answer, inputId, stage) => {
        const request = this.harness.store.get('owner_request', answer.requestId);
        if (request && request.sessionId === sessionId && request.toolCallId === answer.toolCallId)
          this.traceOwnerAnswer(request, 'delivery-failed', {
            inputId,
            code:
              stage === 'checkpoint'
                ? 'OWNER_ANSWER_CHECKPOINT_FAILED'
                : 'OWNER_ANSWER_RECEIPT_FAILED',
          });
      },
      isAskPending: (askId) => this.asks.has(askId),
      getOwnerRequest: (sessionId, askId) => {
        const request = this.harness.store.get('owner_request', askId);
        return request?.sessionId === sessionId && request.checkpointReady
          ? { status: request.status, answer: request.answer }
          : null;
      },
      modelRegistry: this.models,
      authProvider: this.auth,
      toolRegistry: this.tools,
      getDefaultModel: () => this.resolveDefaultModel(),
      getDynamicContext: () => '',
      toolExecution: options.toolExecution,
      context: options.context,
      store: sessionStore,
      retry: () => this.appliedSettings?.retry ?? options.retry,
      fetch: options.fetch,
      ...resolveStreamTimeouts(options, env),
      abortInput: (sessionId) => this.cancelSessionWork(sessionId),
      taskForInput: (sessionId, runId) => {
        if (!runId) return null;
        const context = this.harness.context(sessionId);
        const execution = context && this.harness.store.get('execution', context.executionId);
        return execution?.runtimeRunId === runId ? context!.taskId : null;
      },
      beforePrompt: (...args) => this.promptAdmission.before(...args),
      getSessionTools: (record, runId) => this.sessionTools.forSession(record, runId),
      resolveTools: (session, tools) =>
        this.sessionHarness
          .resolveTools(session, tools)
          .map((tool) => this.bindToolInvocation(session, tool)),
      createResultStore: (session) => this.contextResultStore(session),
      projectSessionImageReferences: options.projectSessionImageReferences,
      toolResultAuthority: (session) => {
        const native = options.toolResultAuthority?.(session);
        const plugin = this.plugins.resultAuthority(() => this.getExecutionBinding(session.id));
        return {
          retainResult: (result, invocation) =>
            native?.retainResult(result, invocation) ?? plugin.retainResult(result, invocation),
          retainFailure: (error, invocation) =>
            native?.retainFailure(error, invocation) ?? plugin.retainFailure(error, invocation),
        };
      },
      getPreparationError: (...args) => this.sessionHarness.getPreparationError(...args),
      getPromptIdentity: (...args) => this.sessionHarness.getPromptIdentity(...args),
      getSystemPrompt: (...args) => this.sessionHarness.getSystemPrompt(...args),
      getContextContributions: async (session, signal) => {
        const task = this.harness.currentTask(session.id),
          adopted = this.plugins.pinnedVersions();
        const pinned = task?.checkpoint.plugins;
        if (Array.isArray(pinned) && task)
          this.assertTaskPluginPins(task, pinned as typeof adopted);
        else if (task) this.harness.checkpoint(task.id, { plugins: adopted });
        return this.sessionHarness.getContextContributions(session, signal);
      },
      onPluginBeforeToolCall: (session, context, signal) => {
        const callId = context.toolCall.id;
        return this.invocationContext.run(
          {
            callId,
            binding: this.getExecutionBinding(session.id),
            generation: this.serviceGeneration,
          },
          () => this.plugins.beforeToolCall(context, signal),
        );
      },
      onAgentEvent: (session, event, signal) => {
        const callId = `plugin-event:${session.id}:${randomUUID()}`;
        return this.invocationContext.run(
          {
            callId,
            binding: this.getExecutionBinding(session.id),
            generation: this.serviceGeneration,
          },
          () => this.plugins.dispatch(event, callId, signal).then(() => undefined),
        );
      },
      getContextBinding: (session) => this.getExecutionBinding(session.id),
      listSkills: (...args) => this.sessionHarness.listSkills(...args),
      onBeforeToolCall: (audit) => this.toolCallPolicy.before(audit),
      isReadOnlyPluginCall: options.isReadOnlyPluginCall,
      shouldYieldAfterTurn: (sessionId) => this.harness.shouldYieldForChildren(sessionId),
      onAfterToolCall: (audit) => this.toolCallPolicy.after(audit),
      now: this.now,
    });
    this.events.subscribe((event) => {
      if (this.disposed || event.type !== 'agent-idle') return;
      queueMicrotask(() => {
        if (this.disposed) return;
        for (const delivery of this.deliveries.pending()) {
          if (delivery.sessionId === event.sessionId)
            void this.deliverReport(delivery).catch(() => undefined);
        }
      });
    });
    // A task must not close under messages queued behind its run, and a temporary child tells its
    // parent how it ended when its own Task settles, not when some awaiting call happens to return.
    this.harness.setPendingInputProbe(
      (sessionId) =>
        this.manager.hasSession(sessionId) && this.manager.inputs.hasQueuedMessages(sessionId),
    );
    this.harness.onTaskSettled((task) => {
      if (
        (task.checkpoint.temporaryTask !== undefined || task.checkpoint.childMessage) &&
        this.childWorkParent(task.sessionId)
      )
        void this.reportTemporaryTask(task.id).catch(() => undefined);
    });
    this.fileScope = new FileScope({
      settings: () => this.appliedSettings,
      files: () => this.options.files,
    });
    this.skillCatalogue = new SkillCatalogue({
      scopeRoot: () => this.appliedSettings?.scopeRoot,
      skillProviders: () => this.options.skillProviders ?? [],
      baseSkills: () => this.skills.list(),
      currentTask: (sessionId) => this.harness.currentTask(sessionId),
      store: () => this.harness.store,
      checkpoint: (taskId, patch) => this.harness.checkpoint(taskId, patch),
      journal: (record, type, data, taskId) => this.harness.journal(record, type, data, taskId),
      offersSkill: (sessionId, skillId) =>
        Boolean(this.sessionHarness.plan(sessionId)?.skills.some((entry) => entry.id === skillId)),
      disposed: () => this.disposed,
    });
    this.childWork = new ChildWork(
      {
        store: () => this.harness.store,
        currentTask: (sessionId) => this.harness.currentTask(sessionId),
        finishTask: (taskId, status, result) => this.harness.finishTask(taskId, status, result),
        journalFor: (session, type, data) =>
          this.harness.journal(this.workBinding(session), type, data),
        journalTask: (task, type, data) => this.harness.journal(task, type, data),
        emitTask: (task) => this.events.emit({ type: 'harness-task', at: this.now(), task }),
        rootTaskOf: (task) => this.rootTaskOf(task),
        now: () => this.now(),
        isSessionBusy: (sessionId) =>
          this.manager.hasSession(sessionId) &&
          (this.manager.getAgent(sessionId).isRunning() ||
            this.manager.inputs.hasQueuedMessages(sessionId)),
        toolsFor: (sessionId) => this.sessionHarness.assembledTools(sessionId),
        sessions: () => this.manager.listSessions(),
        getTask: (taskId) => this.harness.store.get('task', taskId),
        tasks: (sessionId) =>
          allHarnessRecords(this.harness.store, 'task', { sessionId }) as HarnessTask[],
      },
      (filter) => allHarnessRecords(this.harness.store, 'journal', filter),
    );
    this.childWork.setDefaultHost({
      stop: async (taskId) => {
        await this.stopTaskWork(taskId);
      },
      canUnload: (taskId) => this.canUnloadTask(taskId),
    });
    this.messages = new AgentMessages({
      agentsGet: async (agentId) => (await this.agents.get(agentId)) ?? undefined,
      listSessions: () => this.manager.listSessions(),
      prepareInput: (sessionId) => this.manager.prepareInput(sessionId),
      sendToQueue: (input, source, sender) => this.manager.inputs.send(input, source, sender),
      sendAgentMessage: (input) => this.sendAgentMessage(input),
      childWork: this.childWork,
      temporaryBinding: (sessionId) => this.temporaryTaskBindingForSession(sessionId),
      journal: (record, type, data) => this.harness.journal(this.workBinding(record), type, data),
      records: (filter) => allHarnessRecords(this.harness.store, 'journal', filter),
      getTask: (taskId) => this.harness.store.get('task', taskId),
      currentTask: (sessionId) => this.harness.currentTask(sessionId),
      hasNonblockingQuestion: (taskId) =>
        allHarnessRecords(this.harness.store, 'owner_request', { taskId, status: 'pending' }).some(
          (request) => request.deliveryMode === 'nonblocking' && request.checkpointReady,
        ),
      checkpoint: (taskId, patch) => this.harness.checkpoint(taskId, patch),
      resumeTask: (taskId) => this.harness.resumeTask(taskId),
      prepare: (record, spec) => this.harness.prepare(this.workBinding(record), spec as never),
      rootTaskOf: (task) => this.rootTaskOf(task),
      releaseSessionWork: (sessionId) => {
        this.sessionDomain.release(sessionId);
      },
      senderLabel: (sender) => this.application.messageSenderLabel(sender),
      senderNotice: (input) => this.application.messageNotice(input),
      emitTask: (task) => this.events.emit({ type: 'harness-task', at: this.now(), task }),
      now: () => this.now(),
    });
    if (options.devCommands && !options.legacyDevInspection)
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'Legacy developer inspection requires an explicit adapter.',
      );
    this.devInspection = options.devCommands ? options.legacyDevInspection!(this) : null;
  }

  async authorizeInputContinuation(
    target: { workspaceId: string; agentId: string; sessionId: string },
    sender: AgentMessageSender,
    continuation: AgentInputContinuation,
    phase: 'enqueue' | 'admit',
    text: string,
    inputId?: string,
  ): Promise<void> {
    const task = this.harness.store.get('task', continuation.taskId);
    if (
      !this.options.authorizeInputContinuation ||
      !task ||
      task.workspaceId !== target.workspaceId ||
      task.agentId !== target.agentId ||
      task.sessionId !== target.sessionId ||
      !['running', 'queued', 'waiting_owner', 'interrupted'].includes(task.status)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The Task continuation is unavailable.',
      );
    await this.options.authorizeInputContinuation({
      target,
      sender,
      continuation,
      phase,
      text,
      ...(inputId ? { inputId } : {}),
    });
  }

  private assertTaskPluginPins(task: HarnessTask, expected: readonly PluginVersionPin[]): void {
    try {
      this.plugins.assertAdopted(expected);
    } catch (error) {
      const adopted = this.plugins.pinnedVersions();
      if (!this.options.adoptPluginUpgrade?.({ taskId: task.id, expected, adopted })) throw error;
      const updated = this.harness.store.get('task', task.id);
      if (!updated || !Array.isArray(updated.checkpoint.plugins)) throw error;
      this.plugins.assertAdopted(updated.checkpoint.plugins as PluginVersionPin[]);
    }
  }

  private contextResultStore(session: MiaoAgentSession): ContextResultStore | undefined {
    const existing = this.contextStores.get(session.id);
    if (existing) return existing;
    const source = this.options.createContextResultStore?.(session);
    if (!source || typeof source.read !== 'function') return source;
    const store: ContextResultStore = {
      save: (text) => source.save(text),
      read: (id) => source.read(id),
      recoveryAvailable: true,
      ...(source.readRequestImage
        ? { readRequestImage: (id) => source.readRequestImage!(id) }
        : {}),
      ...(source.saveImage ? { saveImage: (data, mime) => source.saveImage!(data, mime) } : {}),
      ...(source.readImage ? { readImage: (id) => source.readImage!(id) } : {}),
    };
    this.contextStores.set(session.id, store);
    return store;
  }
  private roleTools(record: MiaoAgentSession, _getRunId: () => string): AgentTool[] {
    if (!this.options.includeControlTools) return [];
    const managementTools = this.managementTools.get(record.id) ?? [];
    return [...managementTools, ...this.application.reportTools(record)];
  }

  attachSessionPolicy(policy: SessionPolicy): void {
    if (this.sessionPolicy !== emptySessionPolicy)
      throw new AgentRuntimeError('INVALID_COMMAND', 'A session policy is already attached.');
    this.sessionPolicy = policy;
  }
  modelCallAttribution(scope: { sessionId: string; runId?: string }): Record<string, unknown> {
    const context = this.harness.context(scope.sessionId);
    const execution = context ? this.harness.store.get('execution', context.executionId) : null;
    return scope.runId && execution?.runtimeRunId === scope.runId
      ? { taskId: execution.taskId, executionId: execution.id }
      : {};
  }
  publishModelCall(record: Record<string, unknown>): void {
    this.events.emit({
      type: 'model-call',
      at: (record.endedAt as number | undefined) ?? (record.startedAt as number),
      ...record,
    } as never);
  }
  /**
   * Research reads a Session, its Task journal and its model calls; it cannot rename, restore,
   * destroy, cancel, deliver or run another command. Those stay with their owners.
   */
  researchPorts() {
    return {
      sessions: {
        listSessions: () => this.manager.listSessions(),
        createSession: (input: CreateAgentSessionInput) => this.manager.createSession(input),
        getState: (id: string) => this.manager.getState(id),
        hasSession: (id: string) => this.manager.hasSession(id),
        getAgent: (id: string) => ({
          getMessages: () => this.manager.getAgent(id).getMessages(),
          isRunning: () => this.manager.getAgent(id).isRunning(),
        }),
        refreshSessionTools: (id?: string) => this.manager.refreshSessionTools(id),
      },
      tasks: {
        store: {
          get: this.harness.store.get.bind(this.harness.store),
          list: this.harness.store.list.bind(this.harness.store),
        },
        journal: this.harness.journal.bind(this.harness),
      },
      identities: { get: (id: string) => this.agents.get(id) },
      binding: (session: MiaoAgentSession) => this.workBinding(session),
      installIdentity: (session: MiaoAgentSession) => this.installManagementTools(session),
      now: this.now,
      faux: this.faux,
      calls: (id?: string) => this.modelCalls.list(id),
      publish: (event: MiaoAgentEvent) => this.events.emit(event),
      subscribe: this.events.subscribe.bind(this.events),
    };
  }

  /**
   * Start one Host-owned assignment as the private session's current Task. The assignment binding is
   * limited to the keys the Host owns, and `sameWork` decides whether a repeated delivery continues
   * the same Task. Execution, transcript reset and input delivery stay in the Runtime.
   */
  private async startHostTask(input: {
    session: MiaoAgentSession;
    taskId: string;
    title: string;
    prompt: string;
    origin: 'host_notice' | 'owner';
    bindingKey: string;
    binding: unknown;
    requestId: string;
    sameWork(previous: HarnessTask | null | undefined): boolean;
    adopt(): void;
  }): Promise<void> {
    if (!HOST_TASK_BINDING_KEYS.has(input.bindingKey))
      throw new AgentRuntimeError('INVALID_COMMAND', 'Unsupported Host task assignment binding.');
    const session = input.session;
    const previous = this.harness.currentTask(session.id);
    const sameTask = input.sameWork(previous);
    // `workBinding` reads the Store from `harnessBindings`, which only `installManagementTools` fills.
    // After a restart that map is empty, so reading it first wrote (or compared against) a null Store.
    await this.installManagementTools(session);
    const workBinding = this.workBinding(session);
    if (!workBinding.agentId)
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The routine work session has no Miao identity.',
      );
    let task = this.harness.prepare(workBinding, {
      id: input.taskId,
      title: input.title,
      origin: input.origin,
      checkpoint: { [input.bindingKey]: input.binding, childWork: true },
    });
    if (task.status === 'succeeded' || task.status === 'failed' || task.status === 'cancelled')
      throw new AgentRuntimeError('INVALID_COMMAND', 'Routine work task is already terminal.');
    if (previous && previous.id !== task.id && previous.checkpoint[input.bindingKey])
      this.harness.finishTask(previous.id, 'cancelled', 'Main assigned a newer work execution.');
    if (
      task.checkpoint[input.bindingKey] &&
      !sameTask &&
      (task.status === 'queued' || task.status === 'interrupted')
    ) {
      // A repeated delivery for the same task keeps its transcript. A different
      // task starts with a clean transcript in the same private routine session.
      if (previous && previous.id !== task.id && this.manager.hasSession(session.id)) {
        // The private session belongs to this routine alone. A turn still running here is the superseded
        // assignment, so stop it rather than failing the new one with "Cannot clear a running Session".
        const live = this.manager.getAgent(session.id);
        if (live.isRunning()) {
          this.manager.abort(session.id);
          await live.waitForIdle();
        }
        await this.manager.clearConversation(session.id);
      }
    }
    this.harness.checkpoint(task.id, { [input.bindingKey]: input.binding });
    task = this.harness.store.get('task', task.id)!;
    if (task.status === 'interrupted') task = this.harness.resumeTask(task.id);
    input.adopt();
    this.manager.refreshSessionTools(session.id);
    await this.prepareTaskHarness(task);
    await this.manager.prepareInput(session.id);
    await this.manager.inputs.send(
      {
        requestId: input.requestId,
        sessionId: session.id,
        mode: 'steer',
        text: input.prompt,
        images: [],
      },
      'host',
    );
  }

  /** Host application state only: a domain cannot rewrite execution or child-work ownership. */
  private checkpointApplicationState(taskId: string, patch: Record<string, unknown>): void {
    const foreign = Object.keys(patch).filter((key) => !APPLICATION_CHECKPOINT_KEYS.has(key));
    if (foreign.length)
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        `Only application checkpoint state is writable here: ${foreign.join(', ')}.`,
      );
    this.harness.checkpoint(taskId, patch);
  }

  private async stopHostTask(
    sessionId: string,
    stopInput: boolean,
    matches: (task: HarnessTask) => boolean,
  ): Promise<void> {
    const initial = this.harness.currentTask(sessionId);
    const hold = `host-stop:${initial?.id ?? sessionId}`;
    if (stopInput && this.manager.hasSession(sessionId)) {
      this.manager.inputs.holdAuto(sessionId, hold);
      const live = this.manager.getAgent(sessionId);
      if (live.isRunning()) {
        this.manager.abort(sessionId);
        await live.waitForCurrentRun();
      }
      await this.manager.inputs.flush(sessionId);
    }
    const task = this.harness.currentTask(sessionId);
    if (task && matches(task)) this.harness.cancelTask(task.id);
    if (stopInput && this.manager.hasSession(sessionId))
      await this.manager.inputs.releaseAuto(sessionId, hold);
  }

  attachApplication(domain: AgentApplicationDomain): void {
    if (this.application !== emptyApplicationDomain)
      throw new AgentRuntimeError('INVALID_COMMAND', 'An application domain is already attached.');
    this.application = domain;
  }

  /** Bind trusted application work once, before any session input is admitted. */
  attachSessionDomain(domain: SessionDomain): void {
    if (this.sessionDomain !== emptySessionDomain)
      throw new AgentRuntimeError('INVALID_COMMAND', 'A session domain is already attached.');
    this.sessionDomain = domain;
  }

  /** Narrow capabilities for Host work; no product registry, mutable Runtime or arbitrary state setters. */
  sessionWorkPorts() {
    return {
      sessions: {
        listSessions: () => this.manager.listSessions(),
        createSession: (input: CreateAgentSessionInput) => this.manager.createSession(input),
        restoreSession: (id: string) => this.manager.restoreSession(id),
        destroySession: (id: string) => this.manager.destroySession(id),
        renameSession: (id: string, title: string) => this.manager.renameSession(id, title),
        prompt: (id: string, text: string) => this.manager.prompt(id, text),
        steer: (id: string, text: string) => this.manager.steer(id, text),
        getState: (id: string) => this.manager.getState(id),
        setModel: (id: string, model: MiaoModelConfig) => this.manager.setModel(id, model),
        hasSession: (id: string) => this.manager.hasSession(id),
        getAgent: (id: string) => ({
          isRunning: () => this.manager.getAgent(id).isRunning(),
          waitForIdle: () => this.manager.getAgent(id).waitForIdle(),
        }),
        abort: (id: string) => this.manager.abort(id),
        refreshSessionTools: (id?: string) => this.manager.refreshSessionTools(id),
        inputs: {
          state: this.manager.inputs.state.bind(this.manager.inputs),
          flush: this.manager.inputs.flush.bind(this.manager.inputs),
        },
      },
      tasks: {
        store: {
          get: this.harness.store.get.bind(this.harness.store),
          list: this.harness.store.list.bind(this.harness.store),
        },
        currentTask: this.harness.currentTask.bind(this.harness),
        prepare: this.harness.prepare.bind(this.harness),
        context: this.harness.context.bind(this.harness),
        /** Application-owned checkpoint facts only; see `APPLICATION_CHECKPOINT_KEYS`. */
        checkpoint: (taskId: string, patch: Record<string, unknown>) =>
          this.checkpointApplicationState(taskId, patch),
        journal: this.harness.journal.bind(this.harness),
        finishTask: this.harness.finishTask.bind(this.harness),
      },
      startTask: (input: Parameters<AgentRuntime['startHostTask']>[0]) => this.startHostTask(input),
      stopTask: (sessionId: string, stopInput: boolean, matches: (task: HarnessTask) => boolean) =>
        this.stopHostTask(sessionId, stopInput, matches),
      identities: { get: (id: string) => this.agents.get(id) },
      now: this.now,
      disposed: () => this.disposed,
      faux: this.faux,
      isPrivate: (id: string) => this.sessionDomain.has(id),
      publish: (event: MiaoAgentEvent) => this.events.emit(event),
      parentTaskFor: (agentId: string) => this.parentTaskFor(agentId),
      taskForReport: (report: MiaoRunReport) => this.harnessTaskForReport(report),
      validateOwner: (id: string) => this.validateOwnerSession(id),
      assertUsable: (id: string) => this.assertSessionUsable(id),
      cancelSession: (id: string) => this.cancelSessionWork(id),
      cancelRun: (runId: string) =>
        this.execute('cancel-agent-run', { runId }) as Promise<MiaoRunReport | null>,
      deliverReport: (delivery: HarnessDelivery) => this.deliverReport(delivery),
      enqueueReport: this.deliveries.enqueue.bind(this.deliveries),
      linkReport: (taskId: string, runId: string) => {
        try {
          this.harness.linkReport(taskId, runId);
        } catch (error) {
          throw new AgentRuntimeError(
            'INVALID_COMMAND',
            error instanceof Error ? error.message : 'Task is unavailable.',
          );
        }
      },
      forgetSession: (id: string) => {
        this.sessionPolicy.forget(id);
        this.managementTools.delete(id);
        this.harnessBindings.delete(id);
        this.sessionHarness.forget(id);
        this.identitySessions.delete(id);
      },
      bindIdentity: (session: MiaoAgentSession, owner: AgentIdentityRecord) => {
        this.harnessBindings.set(session.id, harnessIdentity(session, owner));
      },
      installIdentity: (session: MiaoAgentSession) => this.installManagementTools(session),
      binding: (session: MiaoAgentSession) => this.workBinding(session),
      continuingSession: (input: { workspaceId: string; agentId: string; title?: string }) =>
        this.continuingSession(input),
      childWorkParent: (id: string) => this.childWorkParent(id),
      childWorkRelation: (id: string) => this.childWorkRelation(id),
      registerChild: (
        session: MiaoAgentSession,
        input: Parameters<AgentRuntime['registerChildWorkRelation']>[1],
      ) => this.registerChildWorkRelation(session, input),
      temporaryBinding: (id: string) => this.temporaryTaskBindingForSession(id),
      isUnloaded: (id: string) => this.isChildWorkUnloaded(id),
      deliverChildNotice: (
        child: MiaoAgentSession,
        parent: MiaoAgentSession,
        requestId: string,
        taskId: string | null,
        text: string,
      ) => this.deliverChildNotice(child, parent, requestId, taskId, text),
    };
  }

  /** Host execution lifecycle over the existing Task authority; no mutable store crosses this port. */
  executionLifecyclePorts() {
    const get = (taskId: string) => {
      const task = this.harness.store.get('task', taskId);
      return task ? structuredClone(task) : null;
    };
    const publish = (task: HarnessTask | null) => {
      if (task)
        this.events.emit({ type: 'harness-task', at: task.updatedAt, task: structuredClone(task) });
      return task ? structuredClone(task) : null;
    };
    const attachExecution = (
      taskId: string,
      executionId: string,
      status: HarnessTask['status'],
    ) => {
      if (
        get(taskId)?.status &&
        ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(get(taskId)!.status)
      )
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'An interrupted or settled Task cannot admit a new attempt.',
        );
      try {
        return publish(this.harness.attachExecution(taskId, executionId, status));
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          code === 'EXTERNAL_EXECUTION_UNSETTLED'
            ? 'The current execution has not settled.'
            : 'Host execution cannot attach to this Task.',
        );
      }
    };
    const finishExecution = (
      taskId: string,
      status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted',
      failure: { code: string; message: string } | null,
      executionId?: string,
    ) => {
      const task = get(taskId);
      if (!executionId || !task || task.checkpoint.neutralExecutionId !== executionId) return task;
      if (
        task.status === 'interrupted' ||
        ['succeeded', 'failed', 'cancelled'].includes(task.status) ||
        task.checkpoint.settledExternalExecutionId === executionId
      )
        return task;
      this.harness.settleExternalTask(taskId, executionId, status, failure ?? undefined);
      const next = this.harness.store.get('task', taskId);
      if (next && status !== 'interrupted')
        this.harness.checkpoint(taskId, { settledExternalExecutionId: executionId });
      return publish(get(taskId));
    };
    return {
      tasks: {
        require: (taskId: string) => {
          const task = get(taskId);
          if (!task) throw new AgentRuntimeError('INVALID_COMMAND', 'Task is unavailable.');
          return {
            data: {
              binding: {
                taskId: task.id,
                workspaceId: task.workspaceId,
                storeId: task.storeId,
                agentId: task.agentId,
                sessionId: task.sessionId,
              },
            },
          };
        },
        attachExecution,
        finishExecution,
        /** Call only after the owning Host has reconciled pending effects; an attach never resumes interrupted work. */
        resumeInterruptedExecution: (
          taskId: string,
          executionId: string,
          expectedRevision: number,
        ) => {
          const task = get(taskId);
          if (
            !task ||
            task.status !== 'interrupted' ||
            task.revision !== expectedRevision ||
            task.checkpoint.neutralExecutionId !== executionId
          )
            throw new AgentRuntimeError(
              'INVALID_COMMAND',
              'Interrupted execution identity or revision changed.',
            );
          try {
            return publish(
              this.harness.resumeInterruptedExecution(taskId, executionId, expectedRevision),
            );
          } catch {
            throw new AgentRuntimeError(
              'INVALID_COMMAND',
              'Interrupted execution identity or revision changed.',
            );
          }
        },
      },
      harness: {
        currentTask: (sessionId: string) => {
          const task = this.harness.currentTask(sessionId);
          return task ? structuredClone(task) : null;
        },
        startExternalTask: (taskId: string, executionId: string) => {
          attachExecution(taskId, executionId, 'running');
        },
        settleExternalTask: (
          taskId: string,
          executionId: string,
          status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted',
          failure?: { code: string; message: string },
        ) => {
          finishExecution(taskId, status, failure ?? null, executionId);
        },
      },
      manager: {
        getAgent: (sessionId: string) => {
          const agent = this.manager.getAgent(sessionId);
          return {
            getRemoteTools: () => agent.getRemoteTools(),
            executeRemoteTool: (
              toolName: string,
              callId: string,
              args: Record<string, unknown>,
              signal: AbortSignal,
            ) => agent.executeRemoteTool(toolName, callId, args, signal),
          };
        },
        listSessions: () => this.manager.listSessions(),
        inputs: {
          hasQueuedMessages: (sessionId: string) =>
            this.manager.inputs.hasQueuedMessages(sessionId),
        },
      },
      modelSystem: this.modelSystem,
    };
  }

  nativeOperationJournal(): WorkspaceFileExecOperationJournal | undefined {
    if (!this.harness.durable) return undefined;
    const bindingOf = (binding: RunBinding | undefined) => {
      if (!binding?.taskId || !binding.executionId || binding.generation !== this.serviceGeneration)
        throw new Error('NATIVE_JOURNAL_BINDING_REQUIRED');
      const task = this.harness.store.get('task', binding.taskId);
      if (
        !task ||
        task.workspaceId !== binding.workspaceId ||
        task.agentId !== binding.agentId ||
        task.sessionId !== binding.sessionId
      )
        throw new Error('NATIVE_JOURNAL_BINDING_MISMATCH');
      return { task, binding };
    };
    return {
      durable: true,
      beforeDispatch: async (record) => {
        const { task, binding } = bindingOf(record.subject.binding);
        if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status))
          throw new Error('TASK_ADMISSION_CLOSED');
        const id = `native:${record.operationId}:dispatch`;
        const existing = this.harness.store.get('journal', id);
        const data = {
          invocationId: record.callId ?? record.operationId,
          operationId: record.operationId,
          generation: record.generation,
          operation: record.operation,
          leaseId: record.leaseId,
        };
        if (existing) {
          if (contextHash(existing.data) !== contextHash(data))
            throw new Error('NATIVE_OPERATION_CONFLICT');
          return;
        }
        const at = this.now();
        this.harness.putJournal({
          ...task,
          kind: 'journal',
          id,
          taskId: task.id,
          executionId: binding.executionId!,
          type: 'tool.started',
          data,
          revision: 0,
          createdAt: at,
          updatedAt: at,
        });
      },
      settled: async (result: WorkspaceFileExecResult) => {
        const { task, binding } = bindingOf(result.subject.binding);
        const id = `native:${result.operationId}:settled`;
        const data = {
          invocationId: result.callId ?? result.operationId,
          operationId: result.operationId,
          resultStatus: result.status,
          resultReceipt: result.receipt,
          generation: result.generation,
        };
        const existing = this.harness.store.get('journal', id);
        if (existing) {
          if (contextHash(existing.data) !== contextHash(data))
            throw new Error('NATIVE_OPERATION_CONFLICT');
          return;
        }
        const at = this.now();
        this.harness.putJournal({
          ...task,
          kind: 'journal',
          id,
          taskId: task.id,
          executionId: binding.executionId!,
          type: result.status === 'returned' ? 'tool.completed' : `tool.${result.status}`,
          data,
          revision: 0,
          createdAt: at,
          updatedAt: at,
        });
      },
    };
  }
  isChildIdentity(agentId: string): boolean {
    return allHarnessRecords(this.harness.store, 'journal', {
      journalTypes: ['session.child-work'],
    }).some(
      (row) =>
        row.agentId === agentId &&
        typeof row.data.parentAgentId === 'string' &&
        row.data.parentAgentId !== agentId,
    );
  }
  setServiceGeneration(generation: string | number): void {
    this.assertActive();
    this.serviceGeneration = generation;
  }
  getExecutionBinding(sessionId: string): RunBinding {
    const context = this.harness.context(sessionId),
      task = this.harness.currentTask(sessionId),
      identity = this.harnessBindings.get(sessionId);
    if (!task && !identity)
      throw new AgentRuntimeAdmissionError(
        'SESSION_NOT_FOUND',
        'The execution Session is unavailable.',
      );
    return {
      workspaceId: task?.workspaceId ?? identity!.workspaceId,
      agentId: task?.agentId ?? identity?.agentId ?? null,
      sessionId,
      taskId: task?.id ?? null,
      executionId:
        context?.executionId ??
        (typeof task?.checkpoint.neutralExecutionId === 'string'
          ? task.checkpoint.neutralExecutionId
          : null),
      generation: this.serviceGeneration,
    };
  }
  attachExecutionResources(host: ExecutionResourceHost): () => void {
    this.assertActive();
    this.executionResources.add(host);
    return () => {
      this.executionResources.delete(host);
    };
  }
  currentInvocationAcceptsImages(): boolean {
    const binding = this.getCurrentExecutionBinding();
    return (
      this.manager.hasSession(binding.sessionId) &&
      this.manager.getAgent(binding.sessionId).acceptsImages()
    );
  }
  getCurrentExecutionBinding(): RunBinding {
    const current = this.invocationContext.getStore();
    if (!current) throw new Error('INVOCATION_BINDING_UNAVAILABLE');
    return current.binding;
  }
  getInvocation(callId: string) {
    const current = this.invocationContext.getStore();
    if (!current || current.callId !== callId) throw new Error('INVOCATION_BINDING_UNAVAILABLE');
    return current;
  }
  async reloadPlugin(
    manifest: PluginManifest,
    bindings: PluginBindings,
  ): Promise<PluginReplacement> {
    const replacement = await this.plugins.replace(manifest, bindings);
    this.manager.refreshSessionTools();
    return replacement;
  }

  private async assertPluginReplaceAllowed(pluginId: string): Promise<void> {
    const pinned = allHarnessRecords(this.harness.store, 'task').some((task) => {
      if (['succeeded', 'failed', 'cancelled'].includes(task.status)) return false;
      const plugins = task.checkpoint.plugins;
      return (
        Array.isArray(plugins) &&
        plugins.some(
          (value) => !!value && typeof value === 'object' && 'id' in value && value.id === pluginId,
        )
      );
    });
    if (pinned) throw new Error('PLUGIN_REPLACEMENT_BLOCKED_BY_TASK_PIN');
    for (const session of await this.manager.listSessions()) {
      if (this.manager.hasSession(session.id) && this.manager.getAgent(session.id).isRunning())
        throw new Error('PLUGIN_REPLACEMENT_BLOCKED_BY_RUNNING_SESSION');
    }
  }
  private bindToolInvocation(session: MiaoAgentSession, tool: AgentTool): AgentTool {
    return {
      ...tool,
      execute: (...args: Parameters<AgentTool['execute']>) =>
        this.invocationContext.run(
          {
            callId: args[0],
            binding: this.getExecutionBinding(session.id),
            generation: this.serviceGeneration,
          },
          () => tool.execute(...args),
        ),
    };
  }
  canUnloadTask(taskId: string): boolean {
    const task = this.harness.store.get('task', taskId);
    return (
      !!task &&
      ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status) &&
      !this.harness.store
        .list('execution', { taskId })
        .some((execution) => ['running', 'waiting_owner'].includes(execution.status)) &&
      !(
        this.manager.hasSession(task.sessionId) && this.manager.getAgent(task.sessionId).isRunning()
      )
    );
  }
  async stopTaskWork(
    taskId: string,
    options: { includeChildren?: boolean } = {},
  ): Promise<ExecutionResourceSettlement> {
    const task = this.harness.store.get('task', taskId);
    if (!task) throw new AgentRuntimeAdmissionError('INVALID_COMMAND', 'Task is unavailable.');
    const rows = allHarnessRecords(this.harness.store, 'task', { workspaceId: task.workspaceId });
    const selected = new Set([taskId]);
    for (; options.includeChildren !== false;) {
      const before = selected.size;
      for (const row of rows)
        if (row.parentTaskId && selected.has(row.parentTaskId)) selected.add(row.id);
      if (selected.size === before) break;
    }
    const tasks = rows.filter((row) => selected.has(row.id));
    const bindings = tasks.map((row) => ({
      workspaceId: row.workspaceId,
      agentId: row.agentId,
      sessionId: row.sessionId,
      taskId: row.id,
      executionId:
        this.harness.context(row.sessionId)?.taskId === row.id
          ? this.harness.context(row.sessionId)!.executionId
          : typeof row.checkpoint.lastExecutionId === 'string'
            ? row.checkpoint.lastExecutionId
            : null,
      generation: this.serviceGeneration,
    }));
    const sessions = [...new Set(tasks.map((row) => row.sessionId))].filter((id) =>
      this.manager.hasSession(id),
    );
    for (const id of sessions) this.manager.inputs.holdAuto(id, `stop:${taskId}`);
    this.harness.transaction(() => {
      for (const row of tasks) this.harness.cancelTask(row.id);
    });
    for (const binding of bindings)
      if (binding.executionId)
        for (const host of this.executionResources) await host.revoke(binding, 'Task stopped');
    await Promise.all(
      sessions.map(async (id) => {
        await this.manager.inputs.pause(id, 'run_stopped');
        this.manager.abort(id);
        await this.manager.getAgent(id).waitForCurrentRun();
        await this.manager.inputs.flush(id);
      }),
    );
    const settled: ExecutionResourceSettlement[] = [];
    for (const binding of bindings)
      if (binding.executionId)
        for (const host of this.executionResources) {
          const drained = await host.drain(binding);
          const released = await host.release(binding);
          settled.push(settleResourceResults([drained, released]));
        }
    await Promise.all(sessions.map((id) => this.manager.inputs.releaseAuto(id, `stop:${taskId}`)));
    return combineResourceSettlements(settled);
  }
  async createChild(
    parentSessionId: string,
    requestId: string,
    task: string,
    parentTaskId: string | null,
    expectedRevision: number | null,
    name?: string,
  ) {
    this.assertActive();
    if (parentTaskId) {
      const current = this.harness.store.get('task', parentTaskId);
      if (
        !current ||
        current.sessionId !== parentSessionId ||
        current.revision !== expectedRevision
      )
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'Parent Task identity or revision changed.',
        );
    }
    return this.delegateTemporaryTask(
      parentSessionId,
      requestId,
      task,
      parentTaskId ? 'agent' : 'host',
      name,
    );
  }
  sendChild(
    parentSessionId: string,
    requestId: string,
    childId: string,
    text: string,
    mode: 'queue' | 'steer',
  ) {
    this.assertActive();
    return this.messageTemporaryTask(parentSessionId, requestId, childId, text, mode);
  }
  replyToParent(sessionId: string, requestId: string, text: string, expectReply: boolean) {
    this.assertActive();
    return this.messageChildParent(sessionId, requestId, text, expectReply);
  }

  /** Enable the Main Harness as the sole owner of execution attempt records. */
  useExternalExecutionOwnership(): void {
    this.harness.setExternalExecutionOwnership(true);
  }

  private async temporaryTaskSessionIds(workspaceId?: string): Promise<Set<string>> {
    const rows = allHarnessRecords(this.harness.store, 'journal', {
      ...(workspaceId ? { workspaceId } : {}),
      journalTypes: ['session.task-work'],
    });
    return new Set(rows.map((record) => record.sessionId));
  }

  /**
   * "Clear context" is deletion of the whole Session: its transcript, display pages, queue journal,
   * Tasks, Executions, delivered messages, Runs and the temporary Sessions its Tasks opened. The
   * Agent, its Store binding and long-term memory are untouched; the next message starts a fresh
   * Session. Another Agent's Task that merely descended from a deleted one keeps its own record and
   * becomes a root. Refuses while anything in the tree is still running.
   */
  private async deleteConversation(
    sessionId: string,
    workspaceId: string,
  ): Promise<{ sessionIds: string[]; taskIds: string[] }> {
    await this.assertPublicSession(sessionId);
    if (this.temporaryTaskBindingForSession(sessionId))
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'A temporary Miao conversation is removed with the conversation it belongs to.',
      );
    await this.manager.prepareInput(sessionId);
    return this.manager.inputs.withIdleSession(sessionId, async () => {
      const sessionIds = new Set([sessionId]),
        taskIds = new Set<string>();
      const tasks = allHarnessRecords(this.harness.store, 'task', { workspaceId });
      const childRelations = allHarnessRecords(this.harness.store, 'journal', {
        workspaceId,
        journalTypes: ['session.child-work'],
      });
      // Include exact registered child Sessions (including idle-created root children) and Task descendants.
      for (let grew = true; grew;) {
        grew = false;
        for (const task of tasks) {
          const owned =
            sessionIds.has(task.sessionId) ||
            (task.checkpoint.temporaryTask !== undefined &&
              task.parentTaskId !== null &&
              taskIds.has(task.parentTaskId));
          if (!owned || taskIds.has(task.id)) continue;
          taskIds.add(task.id);
          sessionIds.add(task.sessionId);
          grew = true;
        }
        for (const relation of childRelations) {
          if (
            relation.type !== 'session.child-work' ||
            typeof relation.data.parentSessionId !== 'string' ||
            !sessionIds.has(relation.data.parentSessionId) ||
            sessionIds.has(relation.sessionId)
          )
            continue;
          sessionIds.add(relation.sessionId);
          grew = true;
        }
      }
      if (
        tasks.some(
          (task) =>
            task.sessionId !== sessionId &&
            sessionIds.has(task.sessionId) &&
            ['queued', 'running', 'waiting_owner', 'waiting_children'].includes(task.status),
        )
      )
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'Agent 正在工作，请先停止当前工作，再清空上下文',
        );
      for (const id of sessionIds) {
        if (this.manager.hasSession(id) && this.manager.getAgent(id).isRunning())
          throw new AgentRuntimeError(
            'INVALID_COMMAND',
            'Agent 正在工作，请先停止当前工作，再清空上下文',
          );
      }
      this.harness.transaction(() => {
        // Descendants owned by someone else outlive their parent as roots.
        for (const task of tasks) {
          if (taskIds.has(task.id) || !task.parentTaskId || !taskIds.has(task.parentTaskId))
            continue;
          this.harness.reparentTask(task.id);
        }
      });
      for (const id of sessionIds) {
        await this.asks.withdrawSession(id);
        await this.manager.destroySession(id);
      }
      if (!this.harness.hasPurge())
        throw new AgentRuntimeError(
          'RUNTIME_ERROR',
          'The Harness store cannot erase a conversation.',
        );
      this.harness.purge({ sessionIds: [...sessionIds], taskIds: [...taskIds] });
      this.runReports.purgeSessions?.([...sessionIds]);
      this.harness.forgetSessions([...sessionIds]);
      for (const id of sessionIds) {
        this.childWork.forget(id);
        this.managementTools.delete(id);
        this.harnessBindings.delete(id);
        this.sessionDomain.forget(id);
        this.identitySessions.delete(id);
      }
      for (const id of sessionIds)
        this.events.emit({ type: 'session-deleted', at: this.now(), workspaceId, sessionId: id });
      return { sessionIds: [...sessionIds], taskIds: [...taskIds] };
    });
  }

  private registerChildWorkRelation(
    session: MiaoAgentSession,
    input: {
      parentSessionId: string | null;
      kind: string;
      taskId: string | null;
      externalTaskId: string | null;
      source: string;
      requestId: string;
      title: string;
      parentAgentId?: string;
      parentTaskId?: string | null;
    },
  ): void {
    this.childWork.register(session, input);
  }

  private childWorkSummary(sessionId: string, workspaceId: string): string {
    return this.childWork.summary(sessionId, workspaceId);
  }

  private temporaryTaskBindingForSession(
    sessionId: string,
  ): { taskId: string; parentTaskId: string | null; rootTaskId: string } | null {
    return this.childWork.bindingForSession(sessionId);
  }

  /** Rechecked after every asynchronous setup boundary; a stopped parent cannot admit a queued child turn. */
  private assertTemporaryTaskAdmission(
    sessionId: string,
    taskId: string,
    parentTaskId: string | null,
  ): HarnessTask {
    const task = this.harness.store.get('task', taskId);
    const parent = parentTaskId ? this.harness.store.get('task', parentTaskId) : null;
    const relation = this.childWorkRelation(sessionId);
    if (
      !task ||
      (parentTaskId && !parent) ||
      relation?.kind !== 'temporary' ||
      (parent && relation.parentSessionId !== parent.sessionId) ||
      task.sessionId !== sessionId ||
      (task.parentTaskId ?? null) !== parentTaskId ||
      (parent && task.workspaceId !== parent.workspaceId) ||
      ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status) ||
      this.harness.currentTask(sessionId)?.id !== task.id
    )
      throw new AgentRuntimeError(
        'ABORTED',
        'The temporary Task or its parent stopped before admission.',
      );
    if (parentTaskId && !task.checkpoint.childMessage && !task.checkpoint.parentMessageAdmitted)
      this.assertTemporaryParentActive(
        parent!.sessionId,
        parentTaskId,
        task.workspaceId,
        relation?.parentAgentId ?? undefined,
      );
    return task;
  }

  private assertTemporaryParentActive(
    sessionId: string,
    parentTaskId: string,
    workspaceId?: string,
    agentId?: string,
  ): HarnessTask {
    const parent = this.harness.store.get('task', parentTaskId);
    if (
      !parent ||
      (workspaceId !== undefined && parent.workspaceId !== workspaceId) ||
      (agentId !== undefined && parent.agentId !== agentId) ||
      parent.sessionId !== sessionId ||
      ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(parent.status) ||
      this.harness.currentTask(parent.sessionId)?.id !== parent.id
    )
      throw new AgentRuntimeError(
        'ABORTED',
        'The parent Task stopped before temporary work was admitted.',
      );
    return parent;
  }

  private assertPublicSession(sessionId: string): Promise<void> {
    return this.sessionDomain.assertPublic(sessionId);
  }

  private workBinding(session: MiaoAgentSession): HarnessBinding {
    return {
      sessionId: session.id,
      workspaceId: session.workspaceId,
      agentId: session.agentId,
      storeId: this.harnessBindings.get(session.id)?.storeId ?? null,
    };
  }

  private parentTaskFor(agentId: string): string | null {
    for (const session of this.harnessBindings.values())
      if (session.agentId === agentId) {
        const task = this.harness.currentTask(session.sessionId);
        if (task && !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status))
          return task.id;
      }
    return null;
  }

  private harnessTaskForReport(report: MiaoRunReport): HarnessTask | null {
    return (
      this.harness.store.get('task', `task:${report.runId}`) ??
      allHarnessRecords(this.harness.store, 'task', {
        sessionId: report.sessionId,
        workspaceId: report.workspaceId,
      }).find(
        (task) =>
          task.legacyRunId === report.runId ||
          (Array.isArray(task.checkpoint.reportIds) &&
            task.checkpoint.reportIds.includes(report.runId)),
      ) ??
      null
    );
  }

  private async validateOwnerSession(sessionId: string): Promise<MiaoAgentSession> {
    await this.assertPublicSession(sessionId);
    const session = (await this.manager.listSessions()).find((item) => item.id === sessionId);
    const agent = session?.agentId ? await this.agents.get(session.agentId) : null;
    if (
      !session ||
      !agent ||
      agent.workspaceId !== session.workspaceId ||
      agent.status !== 'active'
    )
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The owner interaction has no active owning Agent.',
      );
    await this.application.assertOwner(session, agent);
    return session;
  }

  private onOwnerRequest(request: HarnessOwnerRequest): void {
    this.harness.ownerChanged(request);
    const execution = this.harness.store.get('execution', request.executionId);
    if (request.deliveryMode !== 'nonblocking') {
      const task = this.harness.store.get('task', request.taskId);
      if (request.status === 'pending') {
        if (task?.legacyRunId) this.runReports.waitForUser(task.legacyRunId);
      } else if (task?.legacyRunId) this.runReports.resume(task.legacyRunId);
    }
    this.events.emit({
      type: 'owner-request',
      at: this.now(),
      sessionId: request.sessionId,
      runId: execution?.runtimeRunId ?? 'run_unknown',
      request,
      taskId: request.taskId,
      executionId: request.executionId,
    });
    this.publishedOwnerRevisions.set(request.id, request.revision);
    if (request.status === 'pending' && request.checkpointReady && request.revision === 1)
      this.traceOwnerAnswer(request, 'question-created');
    if (request.status === 'answered' && request.answeredAt === request.updatedAt)
      this.traceOwnerAnswer(request, 'answer-accepted');
  }

  private traceOwnerAnswer(
    request: HarnessOwnerRequest,
    phase: NonNullable<AgentRuntimeOptions['onOwnerAnswerTrace']> extends (info: infer T) => void
      ? T extends { phase: infer P }
        ? P
        : never
      : never,
    extra: {
      inputId?: string;
      runId?: string;
      executionId?: string;
      code?: string;
      attempt?: number;
    } = {},
  ): void {
    try {
      this.options.onOwnerAnswerTrace?.({
        phase,
        workspaceId: request.workspaceId,
        sessionId: request.sessionId,
        taskId: request.taskId,
        requestId: request.id,
        toolCallId: request.toolCallId,
        ...extra,
      });
    } catch {
      /* Diagnostics do not change delivery. */
    }
  }

  private resumeOwnerRequest(request: HarnessOwnerRequest): Promise<void> {
    const current = this.queuedTaskResumes.get(request.id);
    if (current) return current;
    const continuation = this.deliveryChains
      .run(request.sessionId, async () => {
        const active = this.sessionContinuations.get(request.sessionId);
        if (active?.taskId === request.taskId) await active.promise.catch(() => undefined);
        await this.continueSessionOnce(request.sessionId, request.taskId, () =>
          this.performOwnerRecovery(request),
        );
      })
      .finally(() => {
        if (this.queuedTaskResumes.get(request.id) === continuation)
          this.queuedTaskResumes.delete(request.id);
      });
    this.queuedTaskResumes.set(request.id, continuation);
    return continuation;
  }

  private continueSessionOnce(
    sessionId: string,
    taskId: string,
    run: () => Promise<void>,
  ): Promise<void> {
    const existing = this.sessionContinuations.get(sessionId);
    if (existing)
      return existing.taskId === taskId
        ? existing.promise
        : Promise.reject(
            new AgentRuntimeError(
              'INVALID_COMMAND',
              'This Session is already resuming another task.',
            ),
          );
    const promise = run().finally(() => {
      if (this.sessionContinuations.get(sessionId)?.promise === promise)
        this.sessionContinuations.delete(sessionId);
    });
    this.sessionContinuations.set(sessionId, { taskId, promise });
    return promise;
  }

  /** All channels converge on the actual owning Session and the same CAS answer. */
  async answerOwnerRequest(
    workspaceId: string,
    sessionId: string,
    askId: string,
    answer: string,
    channel: string,
    expectedRevision?: number,
  ): Promise<HarnessOwnerRequest | void> {
    if (this.disposed)
      throw new AgentRuntimeError('RUNTIME_ERROR', 'The Agent Runtime is shutting down.');
    const session = await this.validateOwnerSession(sessionId);
    const request = this.harness.store.get('owner_request', askId);
    const task = request ? this.harness.store.get('task', request.taskId) : null;
    if (
      !request ||
      !task ||
      session.workspaceId !== workspaceId ||
      request.workspaceId !== workspaceId ||
      request.sessionId !== sessionId ||
      request.agentId !== session.agentId ||
      task.sessionId !== sessionId ||
      task.workspaceId !== workspaceId ||
      task.agentId !== session.agentId ||
      task.storeId !== request.storeId
    )
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The owner request does not belong to this workspace and Session.',
      );
    if (request.status === 'pending')
      await this.application.validateAnswer(session, request, answer);
    return this.asks.answer(sessionId, askId, answer, channel, expectedRevision);
  }

  async listPendingOwnerRequests(workspaceId: string): Promise<HarnessOwnerRequest[]> {
    return (await this.listOwnerRequests(workspaceId)).filter(
      (request) => request.status === 'pending',
    );
  }

  async listOwnerRequests(workspaceId: string): Promise<HarnessOwnerRequest[]> {
    const pending = allHarnessRecords(this.harness.store, 'owner_request', { workspaceId });
    const active: HarnessOwnerRequest[] = [];
    for (const request of pending) {
      if (!request.checkpointReady) continue;
      const session = await this.validateOwnerSession(request.sessionId).catch(() => null);
      if (session?.workspaceId === workspaceId && session.agentId === request.agentId)
        active.push(request);
    }
    return active;
  }

  private async performOwnerRecovery(request: HarnessOwnerRequest): Promise<void> {
    const session = await this.validateOwnerSession(request.sessionId);
    const task = this.harness.store.get('task', request.taskId);
    if (
      !task ||
      task.workspaceId !== session.workspaceId ||
      task.agentId !== session.agentId ||
      task.sessionId !== session.id
    )
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The recovered request has no matching work checkpoint.',
      );
    if (['succeeded', 'failed', 'cancelled'].includes(task.status)) return;
    const owner = session.agentId ? await this.agents.get(session.agentId) : null;
    if (task.storeId !== (owner?.bindingId ?? null))
      throw new AgentRuntimeError('INVALID_COMMAND', 'The recovered Store binding changed.');
    if (request.deliveryMode === 'nonblocking') {
      const attempt = (this.ownerAnswerAttempts.get(request.id) ?? 0) + 1;
      this.ownerAnswerAttempts.set(request.id, attempt);
      this.traceOwnerAnswer(request, 'delivery-started', { attempt });
      const restored = await this.manager.restoreSession(session.id);
      await this.installManagementTools(restored.session);
      await this.manager.repairNonblockingQuestions(session.id, new Set([request.toolCallId]));
      const live = this.manager.getAgent(session.id).isRunning();
      const current = this.harness.currentTask(session.id);
      if (live && current?.id !== task.id)
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'Another Task is using this Session; the accepted answer will be delivered when it finishes.',
        );
      if (!live) this.harness.resumeTaskForOwnerAnswer(task.id);
      const requestId = `owner-answer:${createHash('sha256').update(request.id).digest('hex')}`;
      const receipt = await this.manager.inputs.send(
        {
          sessionId: session.id,
          requestId,
          mode: 'steer',
          text: `Answer to your question ${JSON.stringify(request.question)}: ${request.answer}`,
          images: [],
        },
        'owner',
        undefined,
        {
          ownerAnswer: {
            kind: 'owner-answer',
            requestId: request.id,
            toolCallId: request.toolCallId,
          },
        },
      );
      this.traceOwnerAnswer(request, 'input-admitted', { inputId: receipt.inputId, attempt });
      if (
        this.manager.isOwnerAnswerPersisted(session.id, receipt.inputId) ||
        (await this.manager.hasPersistedInput(session.id, receipt.inputId))
      )
        this.asks.observed(session.id, request.id, request.toolCallId);
      return;
    }
    if (this.manager.hasSession(session.id) && this.manager.getAgent(session.id).isRunning()) {
      if (task.checkpoint.resumeRequestId === request.id) return;
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The owning Session is already working; its saved answer will remain available.',
      );
    }
    const restored = await this.manager.restoreSession(session.id);
    await this.installManagementTools(restored.session);
    await this.manager.resolveRecoveredQuestion(session.id, request.toolCallId, request.answer!);
    if (this.harness.store.get('owner_request', request.id)?.resumeState === 'superseded') return;
    await this.continueRecoveredTask(
      task,
      session,
      `The previous execution process was interrupted. The following is the user's actual answer already received: ${request.question} → ${request.answer}.`,
      request.id,
    );
  }

  private async continueRecoveredTask(
    task: HarnessTask,
    session: MiaoAgentSession,
    reason: string,
    requestId?: string,
  ): Promise<void> {
    if (this.disposed)
      throw new AgentRuntimeError(
        'RUNTIME_ERROR',
        'The saved work must resume in the next Runtime.',
      );
    // A continuation adopts the original task's exact plugin manifest pins before any dispatch.
    const pinnedPlugins = task.checkpoint.plugins;
    if (Array.isArray(pinnedPlugins))
      this.assertTaskPluginPins(
        task,
        pinnedPlugins as ReturnType<typeof this.plugins.pinnedVersions>,
      );
    this.application.beforeResume(task);
    this.harness.resumeTask(task.id);
    this.harness.checkpoint(task.id, {
      ...(requestId ? { resumeRequestId: requestId } : {}),
      recovered: true,
    });
    task = this.harness.store.get('task', task.id)!;
    const continuation = miaoNotice(
      `${reason} Continue the original work objective: ${task.title}. First check the current page/resources and saved results. Treat tool actions from last time that had no confirmed return value as unknown; do not replay old calls.`,
    );
    if (!(await this.application.resume(task, session, continuation)))
      await this.manager.prompt(session.id, continuation);
  }

  async resumeInterruptedTask(workspaceId: string, taskId: string): Promise<HarnessTask> {
    const task = this.harness.store.get('task', taskId);
    if (!task || task.workspaceId !== workspaceId)
      throw new AgentRuntimeError('INVALID_COMMAND', 'The work is unavailable.');
    await this.assertPublicSession(task.sessionId);
    await this.continueSessionOnce(task.sessionId, task.id, () =>
      this.performInterruptedTask(workspaceId, taskId),
    );
    return this.harness.store.get('task', taskId)!;
  }

  private async performInterruptedTask(workspaceId: string, taskId: string): Promise<void> {
    const task = this.harness.store.get('task', taskId);
    if (!task || task.workspaceId !== workspaceId || task.status !== 'interrupted')
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'Only interrupted work in this workspace can be continued.',
      );
    const session = await this.validateOwnerSession(task.sessionId);
    const owner = session.agentId ? await this.agents.get(session.agentId) : null;
    if (
      session.agentId !== task.agentId ||
      session.workspaceId !== task.workspaceId ||
      task.storeId !== (owner?.bindingId ?? null)
    )
      throw new AgentRuntimeError('INVALID_COMMAND', 'The work binding changed.');
    const restored = await this.manager.restoreSession(session.id);
    if (this.manager.getAgent(session.id).isRunning())
      throw new AgentRuntimeError('INVALID_COMMAND', 'This Session is already working.');
    await this.installManagementTools(restored.session);
    await this.manager.repairInterruptedTranscript(session.id, undefined, undefined, task.id);
    const current = this.harness.store.get('task', task.id);
    if (
      !current ||
      current.status !== 'interrupted' ||
      current.workspaceId !== task.workspaceId ||
      current.agentId !== task.agentId ||
      current.sessionId !== task.sessionId
    )
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The interrupted work changed during recovery.',
      );
    await this.continueRecoveredTask(
      current,
      session,
      'The user asked to continue the previously interrupted work.',
    );
  }

  private scheduleHarnessRecovery(): void {
    this.recovery.request();
  }

  /** Join a live recovery; config changes during it trigger one subsequent pass. */
  recoverHarness(): Promise<void> {
    return this.recovery.recover();
  }

  private async *recoveryTasks(): AsyncGenerator<HarnessTask> {
    const pageSize = 25;
    for (let offset = 0; ; offset += pageSize) {
      // Main owns the database now. Let startup IPC and renderer work run
      // between bounded decrypt/validation batches of historical snapshots.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.disposed) return;
      const page = this.harness.store.list('task', { limit: pageSize, offset });
      for (const task of page) yield task;
      if (page.length < pageSize) return;
    }
  }

  private async performHarnessRecovery(): Promise<void> {
    if (this.disposed) return;
    // Rehydrate consumers from durable truth without creating another owner
    // transition or pretending the old execution is running again.
    for (const ask of this.asks.list()) {
      const request = this.harness.store.get('owner_request', ask.id);
      if (!request || this.publishedOwnerRevisions.get(request.id) === request.revision) continue;
      const session = await this.validateOwnerSession(request.sessionId).catch(() => null);
      if (!session) continue;
      const execution = this.harness.store.get('execution', request.executionId);
      this.events.emit({
        type: 'owner-request',
        at: this.now(),
        sessionId: request.sessionId,
        runId: execution?.runtimeRunId ?? 'run_unknown',
        request,
        taskId: request.taskId,
        executionId: request.executionId,
      });
      this.publishedOwnerRevisions.set(request.id, request.revision);
    }
    if (this.disposed) return;
    // Only new Harness-linked reports qualify. Historical reports are not
    // redispatched just because this architecture was introduced.
    for await (const task of this.recoveryTasks()) {
      const ids = Array.isArray(task.checkpoint.reportIds)
        ? (task.checkpoint.reportIds as string[])
        : [];
      const settled = ['succeeded', 'failed'].includes(task.status);
      for (const id of new Set([
        ...ids,
        ...(settled && task.legacyRunId ? [task.legacyRunId] : []),
      ])) {
        const report = this.runReports.get(id);
        if (report && ['succeeded', 'failed'].includes(report.status) && report.requestedByAgentId)
          await this.application.recoverReport(report).catch(() => undefined);
      }
    }
    await this.sessionDomain.recoverReports();
    // Creation is discoverable from the durable relation and live summary; it
    // never queues a parent model turn, including after recovery.
    // Only actual child messages and final reports enter the parent input queue.
    for await (const task of this.recoveryTasks()) {
      if (
        (task.checkpoint.temporaryTask || task.checkpoint.childMessage) &&
        !task.checkpoint.reportedAt &&
        ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status)
      )
        await this.reportTemporaryTask(task.id).catch(() => undefined);
    }
    for (const delivery of this.deliveries.pending())
      void this.deliverReport(delivery).catch(() => undefined);
  }

  private async cancelSessionWork(sessionId: string): Promise<void> {
    if (!(await this.manager.listSessions()).some((session) => session.id === sessionId))
      throw new AgentRuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    // Cancel report state before aborting, so an old runner cannot publish the
    // previous turn's prose as a successful result after Stop.
    for (const run of this.runReports.list({
      status: ['queued', 'running', 'waiting_for_user'],
      limit: 10000,
    })) {
      if (run.sessionId !== sessionId) continue;
      const cancelled = this.runReports.cancel(run.runId);
      const task = this.harnessTaskForReport(run);
      if (task) this.harness.cancelTask(task.id);
      if (cancelled) this.application.report(cancelled);
    }
    for (const task of allHarnessRecords(this.harness.store, 'task', { sessionId }))
      this.harness.cancelTask(task.id);
    if (this.manager.hasSession(sessionId)) this.manager.abort(sessionId);
    await this.asks.withdrawSession(sessionId);
  }

  private harnessContentDiff(before: readonly { id: string }[], after: readonly { id: string }[]) {
    const ids = [...new Set([...before, ...after].map((row) => row.id))].sort();
    return ids.flatMap((id) => {
      const a = before.find((row) => row.id === id),
        b = after.find((row) => row.id === id);
      return contextHash(a) === contextHash(b)
        ? []
        : [
            {
              id,
              change: !a ? 'added' : !b ? 'removed' : 'changed',
              before: a ? contextHash(a) : null,
              after: b ? contextHash(b) : null,
            },
          ];
    });
  }

  /** Fresh provider discovery belongs to independent Task preparation, never a live pin rewrite. */
  private async discoverWorkspaceSkills(binding: { workspaceId: string }) {
    return this.skillCatalogue.discover(binding);
  }

  /** Refresh an isolated catalog preview; never rewrites an existing Task pin. */
  async refreshSkillCatalog(session: MiaoAgentSession) {
    const matches = (value: MiaoAgentSession | undefined) =>
      value?.workspaceId === session.workspaceId &&
      value.agentId === session.agentId &&
      value.id === session.id;
    const before = (await this.manager.listSessions()).find((value) => value.id === session.id);
    if (!matches(before)) throw new AgentRuntimeError('SESSION_NOT_FOUND', 'Session not found.');
    const discovered = await this.skillCatalogue.discover({
      workspaceId: session.workspaceId,
    });
    const after = (await this.manager.listSessions()).find((value) => value.id === session.id);
    if (!matches(after))
      throw new AgentRuntimeError('SESSION_NOT_FOUND', 'Session changed during Skills refresh.');
    const merged = mergeSkillCatalogue(this.skills.list(), {
      skills: discovered.skills,
      issues: [],
    });
    const skills = merged.skills
      .map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        version: skill.version ?? 1,
        modelInvocable: skill.modelInvocable !== false,
        userInvocable: skill.userInvocable !== false,
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
    const currentTask = this.harness.currentTask(session.id);
    return {
      workspaceId: session.workspaceId,
      agentId: session.agentId,
      sessionId: session.id,
      digest: skillSnapshotDigest(skills),
      refreshedAt: this.now(),
      taskId: currentTask?.id ?? null,
      taskPinned: Boolean(currentTask?.checkpoint.harnessContent),
      skills,
      issueCount: discovered.issues.length,
    };
  }

  private async adoptTaskSkill(session: MiaoAgentSession, offered: MiaoSkill) {
    return this.skillCatalogue.adopt(session, offered);
  }

  private prepareTaskHarness(task: HarnessTask): Promise<void> {
    return this.sessionHarness.prepareTaskHarness(task);
  }

  /** Developer inspection uses a copy, never a mutable authorization object. */
  inspectHarness(sessionId: string): HarnessPlan | null {
    return this.sessionHarness.inspectHarness(sessionId);
  }

  /**
   * Read-only context inspection. It never creates a Task, pins content, writes a
   * projection or changes a Session revision.
   */
  async inspectContext(
    session: MiaoAgentSession,
    options: {
      taskId?: string;
      executionId?: string;
      preview?: boolean;
      includeText?: boolean;
    } = {},
  ): Promise<AgentContextInspectionSnapshot | null> {
    const task = options.taskId
      ? this.harness.store.get('task', options.taskId)
      : this.harness.currentTask(session.id);
    if (options.taskId && !task) return null;
    if (task && (task.workspaceId !== session.workspaceId || task.sessionId !== session.id))
      throw Object.assign(new Error('The Task does not belong to the requested Session.'), {
        code: 'TASK_BINDING_MISMATCH',
      });
    const executionId =
      options.executionId ??
      (task
        ? typeof task.checkpoint.neutralExecutionId === 'string'
          ? task.checkpoint.neutralExecutionId
          : typeof task.checkpoint.lastExecutionId === 'string'
            ? task.checkpoint.lastExecutionId
            : null
        : null);
    if (
      executionId &&
      (!task ||
        !allHarnessRecords(this.harness.store, 'execution', { taskId: task.id }).some(
          (execution) => execution.id === executionId,
        ))
    )
      throw Object.assign(new Error('The Execution does not belong to the requested Task.'), {
        code: 'EXECUTION_BINDING_MISMATCH',
      });

    const includeText = options.includeText === true;
    if (options.preview) {
      if (!this.contextDiscovery)
        throw Object.assign(new Error('No consumer-defined context discovery is configured.'), {
          code: 'CONTEXT_DISCOVERY_NOT_CONFIGURED',
        });
      const preview = await this.contextDiscovery.discover({
        workspaceId: session.workspaceId,
        sessionId: session.id,
        agentId: session.agentId,
        scopeRoot: this.appliedSettings?.scopeRoot,
      });
      return buildContextInspection({
        session,
        task,
        executionId,
        pinned: task ? this.sessionHarness.contextSourcesForInspection(task) : null,
        view: await this.manager.readContextInspection(session.id),
        includeText,
        preview,
      });
    }

    const pinned = task ? this.sessionHarness.contextSourcesForInspection(task) : null;
    const note =
      task && !pinned && this.contextDiscovery
        ? task.checkpoint.lastExecutionId || task.checkpoint.lastRuntimeRunId
          ? 'CONTEXT_DISCOVERY_NOT_PINNED_LEGACY_TASK'
          : 'CONTEXT_DISCOVERY_NOT_PINNED'
        : null;
    return buildContextInspection({
      session,
      task,
      executionId,
      pinned,
      view: await this.manager.readContextInspection(session.id),
      includeText,
      note,
    });
  }

  private get providerIds(): string[] {
    return this.models.getProviderIds();
  }

  /** What this Session cannot do with files; see FileScope.limitations. */
  private sessionLimitations(
    toolNames: readonly string[],
    canSeeImages: boolean,
    workspaceId?: string,
  ): string[] {
    return this.fileScope.limitations(toolNames, canSeeImages, workspaceId);
  }

  /** Read, write or neither; see FileScope.accessMode. */
  private fileAccessMode(
    settings: MiaoSettings | undefined = this.appliedSettings,
  ): FileAccessMode {
    return this.fileScope.accessMode(settings);
  }

  private reconcileFileTools(_settings: MiaoSettings): void {
    this.fileScope.reconcile();
  }

  /** Most recent router decision, for the debug inspector and tests. */
  private resolveDefaultModel(): MiaoModelConfig {
    return resolveDefaultModel({
      defaults: () => [this.options.defaultModel, this.appliedSettings?.defaultModel],
      connections: this.modelAccess,
      catalog: {
        hasCatalog: this.models.hasCatalog,
        hasModel: (model) => this.models.hasModel(model),
        libraryModels: (providerId) => this.models.libraryModels(providerId),
        providerIds: () => this.providerIds,
      },
      apiKey: (providerId) => this.auth.getApiKey(providerId),
      faux: this.faux,
      env: this.options.env ?? process.env,
    });
  }

  get defaultModel(): MiaoModelConfig {
    return this.resolveDefaultModel();
  }

  /** Shared lifecycle guard for runtime commands and application-owned queries. */
  assertActive(): void {
    if (this.disposed) {
      throw new AgentRuntimeError('RUNTIME_ERROR', 'Agent runtime is shutting down');
    }
  }

  /** Validate + dispatch a typed runtime command. Application projections are handled by Main. */
  async execute(type: AgentCommandType, payload: unknown): Promise<unknown> {
    this.assertActive();

    const schema = AGENT_COMMAND_PAYLOAD_SCHEMAS[type];
    if (!schema)
      throw new AgentRuntimeError('INVALID_COMMAND', `Unknown agent command: ${String(type)}`);
    const parsed = schema.safeParse(payload ?? {});
    if (!parsed.success) {
      throw new AgentRuntimeError('INVALID_COMMAND', `Invalid payload for "${type}"`, {
        issues: parsed.error.issues.map((issue) => issue.message),
      });
    }
    const input = parsed.data as Record<string, unknown>;

    switch (type) {
      case 'task-delegate':
        return this.delegateTemporaryTask(
          input.sessionId as string,
          input.requestId as string,
          input.task as string,
          input.source === 'user' ? 'user' : 'host',
        );
      case 'host-run-progress': {
        const task = this.harness.store.get('task', input.taskId as string);
        if (!task || task.workspaceId !== input.workspaceId || !task.legacyRunId) return null;
        return this.runReports.setProgress(
          task.legacyRunId,
          input.progress as MiaoRunReport['progress'],
        );
      }
      case 'list-agent-runs':
        return this.runReports.list({
          workspaceId: input.workspaceId as string,
          agentId: input.agentId as string | undefined,
        });
      case 'publish-inline-result':
        await this.assertPublicSession(input.sessionId as string);
        return this.manager.publishInlineResult(
          input.workspaceId as string,
          input.sessionId as string,
          input.result as import('../foundation/contracts/index').InlineResultPublish,
        );
      case 'read-inline-result':
      case 'read-inline-result-source': {
        await this.assertPublicSession(input.sessionId as string);
        const stored = await this.manager.readInlineResult(
          input.workspaceId as string,
          input.sessionId as string,
          input.id as string,
        );
        if (!stored) return null;
        if (type === 'read-inline-result') return stored.document;
        const source = stored.document.sources.find((source) => source.id === input.sourceId);
        return source ? { ...source, content: stored.sourceContents[source.id] } : null;
      }
      case 'get-agent-run':
        return this.runReports.get(input.runId as string) ?? null;
      case 'list-harness-tasks': {
        const hidden = await this.sessionDomain.ids(input.workspaceId as string);
        return allHarnessRecords(this.harness.store, 'task', {
          workspaceId: input.workspaceId as string,
          sessionId: input.sessionId as string | undefined,
        }).filter((task) => !hidden.has(task.sessionId));
      }
      case 'version-use-users':
        return versionUsers(
          this.harness.store,
          input.workspaceId as string,
          input.key as import('../foundation/contracts/index').VersionUseKey,
        );
      case 'get-harness-task': {
        const task = this.harness.store.get('task', input.taskId as string);
        if (!task || task.workspaceId !== input.workspaceId) return null;
        await this.assertPublicSession(task.sessionId);
        const versionUses = new HarnessVersionUseLedger(
          this.harness.store,
          {
            workspaceId: task.workspaceId,
            sessionId: task.sessionId,
            agentId: task.agentId,
            storeId: task.storeId,
            taskId: task.id,
            executionId: null,
            runId: null,
          },
          this.now,
        ).usedBy({ kind: 'task', id: task.id });
        return {
          task,
          executions: allHarnessRecords(this.harness.store, 'execution', { taskId: task.id }),
          versionUses,
          requests: allHarnessRecords(this.harness.store, 'owner_request', { taskId: task.id }),
          journal: allHarnessRecords(this.harness.store, 'journal', { taskId: task.id }),
          deliveries: allHarnessRecords(this.harness.store, 'delivery', { taskId: task.id }),
        };
      }
      case 'resume-harness-task':
        return this.resumeInterruptedTask(input.workspaceId as string, input.taskId as string);
      case 'cancel-agent-run': {
        const run = this.runReports.get(input.runId as string);
        if (!run) return null;
        const cancelled = this.runReports.cancel(run.runId);
        if (run.sessionId && this.manager.hasSession(run.sessionId))
          this.manager.abort(run.sessionId);
        if (run.sessionId) await this.asks.withdrawSession(run.sessionId);
        const task = this.harnessTaskForReport(run);
        if (task) this.harness.cancelTask(task.id);
        if (cancelled && cancelled.status === 'cancelled' && run.status !== 'cancelled')
          this.application.report(cancelled);
        return cancelled ?? null;
      }
      case 'input-send':
      case 'input-state':
      case 'input-update':
      case 'input-remove':
      case 'input-move':
      case 'input-promote':
      case 'input-pause':
      case 'input-resume': {
        const sessionId = input.sessionId as string;
        await this.assertPublicSession(sessionId);
        await this.manager.prepareInput(sessionId);
        const owner = (await this.manager.listSessions()).find(
          (session) => session.id === sessionId,
        );
        const identity = owner?.agentId ? await this.agents.get(owner.agentId) : null;
        if (!owner || !identity || identity.status !== 'active')
          throw new AgentRuntimeError('SESSION_NOT_FOUND', '会话不可用。');
        // Queue reads/edits do not execute a capability. The dispatch-time beforePrompt
        // boundary installs current management tools once when an input actually runs.
        if (type === 'input-send')
          return this.manager.inputs.send(
            input as unknown as import('../foundation/contracts/index').AgentSendInput,
          );
        if (type === 'input-state') return this.manager.inputs.state(sessionId);
        if (type === 'input-pause' || type === 'input-resume')
          return this.manager.inputs.pause(sessionId, type === 'input-pause' ? 'owner' : null);
        return this.manager.inputs.edit(
          sessionId,
          input.inputId as string,
          type.slice(6) as 'update' | 'remove' | 'move' | 'promote',
          input as never,
        );
      }
      case 'read-conversation':
        await this.assertPublicSession(input.sessionId as string);
        return this.manager.readConversation(
          input.sessionId as string,
          input.workspaceId as string,
          input.before as number | undefined,
          input.revision as string | undefined,
        );
      case 'prepare-session': {
        await this.assertPublicSession(input.sessionId as string);
        const restored = await this.manager.restoreSession(input.sessionId as string, false);
        await this.installManagementTools(restored.session);
        return restored.state;
      }
      case 'restore-session': {
        await this.assertPublicSession(input.sessionId as string);
        const restored = await this.manager.restoreSession(input.sessionId as AgentSessionId);
        await this.installManagementTools(restored.session);
        return restored;
      }
      case 'fork-session': {
        await this.assertPublicSession(input.sessionId as string);
        const source = (await this.manager.listSessions()).find(
          (session) => session.id === input.sessionId,
        );
        if (!source)
          throw new AgentRuntimeError(
            'SESSION_NOT_FOUND',
            `Session not found: ${String(input.sessionId)}`,
          );
        if (input.workspaceId && input.workspaceId !== source.workspaceId) {
          throw new AgentRuntimeError(
            'INVALID_COMMAND',
            'Forking into another workspace requires an explicit transfer flow',
          );
        }
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'Each Agent keeps one continuous conversation; forking would split its history',
        );
      }
      case 'create-session': {
        const agentId =
          typeof input.agentId === 'string'
            ? input.agentId
            : (await this.agents.ensureManager(input.workspaceId as string)).id;
        const owner = await this.agents.get(agentId);
        if (!owner || owner.workspaceId !== input.workspaceId || owner.status !== 'active') {
          throw new AgentRuntimeError(
            'INVALID_COMMAND',
            'The session Agent must be active in the same workspace',
          );
        }
        if (input.businessWorkId)
          throw new AgentRuntimeError(
            'INVALID_COMMAND',
            'Business conversations are application-owned.',
          );
        const session = await this.continuingSession({
          ...(input as unknown as CreateAgentSessionInput),
          agentId,
        });
        await this.installManagementTools(session);
        if (input.model) {
          if (this.manager.getAgent(session.id).isRunning()) {
            throw new AgentRuntimeError(
              'INVALID_COMMAND',
              'The model cannot change while this Agent is working',
            );
          }
          await this.manager.setModel(session.id, input.model as MiaoModelConfig);
        }
        return (
          (await this.manager.listSessions()).find((item) => item.id === session.id) ?? session
        );
      }
      case 'destroy-session':
        await this.assertPublicSession(input.sessionId as string);
        if (
          this.devInspection &&
          allHarnessRecords(this.harness.store, 'journal', {
            sessionId: input.sessionId as string,
            journalTypes: ['session.dev-cli'],
          }).length > 0
        ) {
          const agent = this.manager.hasSession(input.sessionId as string)
            ? this.manager.getAgent(input.sessionId as string)
            : undefined;
          if (agent?.isRunning())
            throw new AgentRuntimeError('INVALID_COMMAND', 'Developer session is busy');
          return this.manager.destroySession(input.sessionId as string);
        }
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'An Agent’s continuous conversation is removed only with its Store',
        );
      case 'rename-session':
        await this.assertPublicSession(input.sessionId as string);
        return this.manager.renameSession(input.sessionId as string, input.title as string);
      case 'list-sessions': {
        const hidden = await this.sessionDomain.ids();
        for (const sessionId of await this.temporaryTaskSessionIds()) hidden.add(sessionId);
        return (await this.manager.listSessions()).filter((session) => !hidden.has(session.id));
      }
      case 'get-state':
        await this.assertPublicSession(input.sessionId as string);
        return this.manager.getState(input.sessionId as string);
      case 'prompt':
        await this.assertPublicSession(input.sessionId as string);
        await this.assertSessionUsable(input.sessionId as string);
        // Remembered so a shadow comparison knows what the session is trying to
        // achieve. Without it the planner is handed an empty goal, produces no
        // subgoal, and every decision point goes unlabelled.
        this.sessionPolicy.prompt(input.sessionId as string, input.text as string);
        await this.manager.prepareInput(input.sessionId as string);
        await this.manager.inputs.send({
          requestId: `prompt_${Date.now()}_${Math.random()}`,
          sessionId: input.sessionId as string,
          mode: 'steer',
          text: input.text as string,
          images: input.images as AgentImage[] | undefined,
        });
        return;
      case 'abort':
        await this.assertPublicSession(input.sessionId as string);
        return this.cancelSessionWork(input.sessionId as string);
      case 'steer':
      case 'interrupt-and-prompt':
      case 'follow-up': {
        const sessionId = input.sessionId as string;
        await this.assertPublicSession(sessionId);
        await this.assertSessionUsable(sessionId);
        await this.manager.prepareInput(sessionId);
        const mode = type === 'steer' ? 'steer' : type === 'follow-up' ? 'queue' : 'interrupt';
        await this.manager.inputs.send({
          requestId: `legacy_${Date.now()}_${Math.random()}`,
          sessionId,
          mode,
          text: input.text as string,
          images: input.images as AgentImage[] | undefined,
        });
        return;
      }
      case 'answer-ask':
      case 'list-pending-asks':
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'Question cards are owned by the Host, not the framework.',
        );
      case 'set-model':
        await this.assertPublicSession(input.sessionId as string);
        return this.manager.setModel(input.sessionId as string, input.model as MiaoModelConfig);
      case 'set-thinking-level':
        await this.assertPublicSession(input.sessionId as string);
        return this.manager.setThinkingLevel(
          input.sessionId as string,
          input.level as NonNullable<MiaoModelConfig['thinkingLevel']>,
        );
      case 'compact-session':
        await this.assertPublicSession(input.sessionId as string);
        return this.manager.compactSession(
          input.sessionId as string,
          input.instructions as string | undefined,
        );
      case 'list-skills':
        await this.assertPublicSession(input.sessionId as string);
        return this.manager.listSkills(input.sessionId as string);
      case 'list-models':
        return this.models.listModels(input.providerId as string | undefined);
      case 'list-providers':
        return this.models.providers();
      case 'health':
        return this.health();
      case 'test-set-faux-responses':
        return this.setFauxResponses(
          input.responses as Array<{
            text?: string;
            thinking?: string;
            toolCall?: { name: string; arguments?: Record<string, unknown> };
            stopReason?: 'toolUse' | 'length';
          }>,
        );
      case 'apply-settings': {
        const settings = input.settings as MiaoSettings;
        this.appliedSettings = settings;
        this.reconcileFileTools(settings);
        this.manager.refreshSessionTools();
        this.scheduleHarnessRecovery();
        return settings;
      }
      case 'apply-model-catalog':
        return this.applyModelCatalog(input.models as EffectiveModelConfig[]);
      case 'apply-provider-catalog':
        return this.applyProviderCatalog(
          input.providers as AgentProviderConfig[],
          input.models as EffectiveModelConfig[],
        );
      case 'shutdown':
        await this.dispose();
        return undefined;
      default:
        throw new AgentRuntimeError('INVALID_COMMAND', `Unknown agent command: ${String(type)}`);
    }
  }

  private setFauxResponses(
    responses: Array<{
      text?: string;
      thinking?: string;
      toolCall?: { name: string; arguments?: Record<string, unknown> };
      /** Report a tool-use stop with no tool call in the content. */
      stopReason?: 'toolUse' | 'length';
    }>,
  ): void {
    if (!this.fauxHandle) {
      throw new AgentRuntimeError('INVALID_COMMAND', 'Faux provider is not enabled');
    }
    const messages = responses.map((response) => {
      if (response.toolCall) {
        return fauxAssistantMessage(
          fauxToolCall(response.toolCall.name, response.toolCall.arguments ?? {}),
          { stopReason: 'toolUse' },
        );
      }
      if (response.thinking !== undefined) {
        return fauxAssistantMessage(fauxThinking(response.thinking));
      }
      return fauxAssistantMessage(
        response.text ?? '',
        response.stopReason ? { stopReason: response.stopReason } : undefined,
      );
    });
    this.fauxHandle.setResponses(messages);
  }

  /**
   * Adopt the SQLite model library as the authoritative model configuration.
   *
   * Existing sessions keep their model selection, but new sessions and
   * subsequent turns use the library's context window / max output.
   */
  applyModelCatalog(entries: EffectiveModelConfig[]): void {
    this.modelCatalog.applyModelCatalog(entries);
    this.manager.refreshSessionModels();
    this.scheduleHarnessRecovery();
  }

  /** Replace user-owned connections while keeping built-in test/providers intact. */
  applyProviderCatalog(providers: AgentProviderConfig[], entries: EffectiveModelConfig[]): void {
    this.modelCatalog.applyProviderCatalog(providers, entries);
    this.manager.refreshSessionModels();
    this.scheduleHarnessRecovery();
  }

  /**
   * Model configuration for the generic engine.
   *
   * The model library is the authority. The legacy OpenRouter connection and a
   * user-created provider are the only sources that can answer without a library
   * row; anything else is refused rather than silently given a default model.
   */

  /** Resolve the endpoint and credential for one model transport request. */

  /** Wrap an already-observed fetch so the generic engine still records HTTP evidence. */

  /**
   * Delete a Store and its Agent.
   *
   * The Agent's work is stopped first: active Runs are cancelled (their
   * reports stay with the manager) and live Sessions are destroyed, so nothing
   * is still writing when the registry removes the rows.
   */

  /**
   * The Session's authoritative identity, read once from the Agent registry: the Harness binding it
   * runs under, the role its tools may act as, and whether it is a temporary child.
   * Nothing here installs tools or exposes the registry to a domain object.
   */
  private async resolveSessionIdentity(session: MiaoAgentSession): Promise<{
    binding: HarnessIdentity;
    owner: AgentIdentityRecord | undefined;
    temporary: boolean;
  }> {
    // A temporary Miao works inside one parent task: it neither delegates, reports as a store Agent,
    // nor talks to the user. Its only reach is the parent, through the message channel.
    const temporary =
      this.temporaryTaskBindingForSession(session.id) !== null ||
      this.childWorkParent(session.id) !== null;
    // The session's role is its Agent's, read from the registry: a store Agent
    // gets the registration tools, the manager gets the management tools above.
    const owner: AgentIdentityRecord | undefined = session.agentId
      ? await this.agents.get(session.agentId)
      : undefined;
    const binding = harnessIdentity(session, owner);
    const relation = temporary ? this.childWorkRelation(session.id) : null;
    if (
      relation?.kind === 'temporary' &&
      relation.ownerAgentId === session.agentId &&
      relation.parentAgentId &&
      relation.parentSessionId &&
      owner?.parentAgentId === relation.parentAgentId
    ) {
      const parent = await this.agents.get(relation.parentAgentId);
      if (parent?.workspaceId === session.workspaceId && parent.status === 'active')
        binding.temporaryParent = {
          agentId: relation.parentAgentId,
          sessionId: relation.parentSessionId,
        };
    }
    this.harnessBindings.set(session.id, binding);
    if (owner) this.identitySessions.add(session.id);
    else this.identitySessions.delete(session.id);
    return { binding, owner, temporary };
  }

  private async installManagementTools(
    session: MiaoAgentSession,
    refreshTools = true,
  ): Promise<void> {
    const identity = await this.resolveSessionIdentity(session);
    this.managementTools.set(session.id, await this.assembleSessionTools(session, identity));
    if (refreshTools) this.manager.refreshSessionTools(session.id);
  }

  /**
   * Which tools this Session owns. The application domain supplies its product tools; the Runtime
   * adds only the interaction and child-lifecycle capabilities the kernel itself enforces.
   */
  private async assembleSessionTools(
    session: MiaoAgentSession,
    identity: { owner: AgentIdentityRecord | undefined; temporary: boolean },
  ): Promise<AgentTool[]> {
    const { owner, temporary } = identity;
    const installedTools = await this.application.managementTools(session, temporary);
    installedTools.push(
      createHtmlPresentation((request, signal) =>
        this.manager.queueInlineHtml(
          session.workspaceId,
          session.id,
          this.manager.getAgent(session.id).getState().runId ?? undefined,
          request,
          signal,
        ),
      ),
    );
    if (!this.options.includeControlTools) return installedTools;
    if (
      owner &&
      owner.workspaceId === session.workspaceId &&
      owner.status === 'active' &&
      !this.sessionPolicy.isolated(session.id)
    ) {
      const toolSession = {
        id: session.id,
        agentId: session.agentId,
        workspaceId: session.workspaceId,
      };
      if (!temporary) {
        installedTools.push(
          createAgentTasksListTool({
            session: toolSession,
            list: (parentId, includeUnloaded) => this.listChildWork(parentId, includeUnloaded),
          }),
        );
        installedTools.push(
          ...createChildLifecycleTools({
            session: toolSession,
            manage: (action, taskId, reason) =>
              this.manageChildWork(session.id, taskId, action, reason),
          }),
        );
      }
      if (temporary) {
        installedTools.push(
          createMessageParentTool({
            session: toolSession,
            send: (request) =>
              this.messageChildParent(
                request.sessionId,
                request.requestId,
                request.text,
                request.expectReply,
              ),
          }),
        );
      } else {
        installedTools.push(
          createTemporaryTaskDelegationTool({
            session: toolSession,
            delegate: (request) =>
              this.delegateTemporaryTask(
                request.sessionId,
                request.requestId,
                request.task,
                'agent',
              ),
          }),
        );
        installedTools.push(
          createTemporaryTaskReadReportTool({
            session: toolSession,
            readReport: (request) =>
              this.readTemporaryTaskReport(request.sessionId, request.requestId, request.taskId),
          }),
        );
        installedTools.push(
          createMessageTaskTool({
            session: toolSession,
            send: (request) =>
              this.messageTemporaryTask(
                request.sessionId,
                request.requestId,
                request.taskId,
                request.text,
                request.mode,
              ),
          }),
        );
      }
    }
    return installedTools;
  }

  /** New children have a durable independent Agent identity and private Session. Existing shared-identity records remain readable. */
  private async delegateTemporaryTask(
    sessionId: string,
    requestId: string,
    rawTask: string,
    source: 'agent' | 'user' | 'host' = 'host',
    name?: string,
  ): Promise<{
    childId: string;
    parentId: string;
    taskId: string;
    sessionId: string;
    status: HarnessTask['status'];
  }> {
    const taskText = rawTask.trim();
    const childName = name?.trim();
    if (name !== undefined && (!childName || childName.length > 80))
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'A child name must contain 1 to 80 characters.',
      );
    if (!taskText || taskText.length > 20_000 || !requestId || requestId.length > 200)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'A temporary task needs a bounded request id and task description.',
      );
    const parentSession = (await this.manager.listSessions()).find((item) => item.id === sessionId);
    if (!parentSession || !parentSession.agentId)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The current conversation has no active Miao identity.',
      );
    const owner = await this.agents.get(parentSession.agentId);
    if (!owner || owner.workspaceId !== parentSession.workspaceId || owner.status !== 'active')
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The current Miao identity is no longer active.',
      );
    if (
      this.isChildIdentity(owner.id) ||
      this.sessionPolicy.isolated(sessionId) ||
      this.temporaryTaskBindingForSession(sessionId) ||
      this.sessionDomain.has(sessionId) ||
      this.childWorkParent(sessionId)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'A child or isolated session cannot delegate temporary work.',
      );
    const currentTask = this.harness.currentTask(sessionId);
    const parent =
      source === 'agent' &&
      currentTask &&
      !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(currentTask.status)
        ? currentTask
        : null;
    if (source === 'agent' && !parent)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'Agent delegation requires an active parent Task.',
      );
    if (
      parent &&
      (parent.workspaceId !== parentSession.workspaceId ||
        parent.sessionId !== sessionId ||
        parent.agentId !== owner.id)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The current parent Task is unavailable.',
      );
    const root = parent ? this.rootTaskOf(parent) : null;
    if (root && root.workspaceId !== parentSession.workspaceId)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'Temporary work must remain inside the current workspace task tree.',
      );
    const identity = `${parentSession.workspaceId}\0${owner.id}\0${source}\0${parent?.id ?? `session:${sessionId}`}\0${requestId}`;
    const taskId = `temporary-task:${createHash('sha256').update(identity).digest('hex').slice(0, 40)}`;
    const sourceFingerprint = createHash('sha256')
      .update(childName ? JSON.stringify([taskText, childName]) : taskText)
      .digest('hex');
    const identityOf = (child: {
      taskId: string;
      sessionId: string;
      status: HarnessTask['status'];
    }) => ({
      ...child,
      childId: this.childId(parentSession.workspaceId, child.sessionId),
      parentId: owner.id,
    });
    const inFlight = this.temporaryTaskCreations.get(taskId);
    if (inFlight) {
      if (inFlight.fingerprint !== sourceFingerprint)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'This task request id already names different work.',
        );
      return identityOf(await inFlight.promise);
    }
    const creation = (async (): Promise<{
      taskId: string;
      sessionId: string;
      status: HarnessTask['status'];
    }> => {
      const existing = this.harness.store.get('task', taskId);
      if (existing) {
        const marker = existing.checkpoint.temporaryTask as
          | { requestId?: unknown; fingerprint?: unknown; rootTaskId?: unknown }
          | undefined;
        const childSession = (await this.manager.listSessions()).find(
          (item) => item.id === existing.sessionId,
        );
        const relation = this.childWorkRelation(existing.sessionId);
        if (
          (existing.parentTaskId ?? null) !== (parent?.id ?? null) ||
          existing.workspaceId !== parentSession.workspaceId ||
          relation?.parentAgentId !== owner.id ||
          marker?.requestId !== requestId ||
          marker?.fingerprint !== sourceFingerprint ||
          marker?.rootTaskId !== (root?.id ?? existing.id) ||
          relation?.parentSessionId !== sessionId ||
          relation.source !== source ||
          !childSession ||
          childSession.workspaceId !== parentSession.workspaceId ||
          childSession.agentId !== existing.agentId
        )
          throw new AgentRuntimeAdmissionError(
            'INVALID_COMMAND',
            'This task request id already names different work.',
          );
        return { taskId, sessionId: existing.sessionId, status: existing.status };
      }
      // Delegation is a starting prompt and nothing else. The child reads whatever Memory or Knowledge it
      // needs itself, inside its own budget; no M&K material or version use is carried across.
      if (
        parent &&
        (!this.harness.store.get('task', parent.id) ||
          this.harness.store.get('task', parent.id)!.revision !== parent.revision ||
          ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(
            this.harness.store.get('task', parent.id)!.status,
          ) ||
          this.harness.currentTask(sessionId)?.id !== parent.id)
      )
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The parent Task stopped before temporary work could be admitted.',
        );
      return this.createTemporaryTask(
        parentSession,
        owner,
        parent,
        root?.id ?? taskId,
        taskId,
        requestId,
        sourceFingerprint,
        taskText,
        source,
        childName,
      );
    })();
    const pendingCreation = { fingerprint: sourceFingerprint, promise: creation };
    this.temporaryTaskCreations.set(taskId, pendingCreation);
    try {
      return identityOf(await creation);
    } finally {
      if (this.temporaryTaskCreations.get(taskId) === pendingCreation)
        this.temporaryTaskCreations.delete(taskId);
    }
  }

  private rootTaskOf(task: HarnessTask): HarnessTask {
    const seen = new Set<string>();
    let current = task;
    for (;;) {
      if (seen.has(current.id))
        throw new AgentRuntimeError('INVALID_COMMAND', 'Task ancestry contains a cycle.');
      seen.add(current.id);
      if (!current.parentTaskId) return current;
      const parent = this.harness.store.get('task', current.parentTaskId);
      if (!parent || parent.workspaceId !== current.workspaceId)
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'Task ancestry crosses a workspace boundary.',
        );
      current = parent;
    }
  }

  private async createTemporaryTask(
    parentSession: MiaoAgentSession,
    owner: AgentIdentityRecord,
    parent: HarnessTask | null,
    rootTaskId: string,
    taskId: string,
    requestId: string,
    fingerprint: string,
    taskText: string,
    source: 'agent' | 'user' | 'host',
    childName?: string,
  ): Promise<{ taskId: string; sessionId: string; status: HarnessTask['status'] }> {
    const existing = this.harness.store.get('task', taskId);
    if (existing) {
      const marker = existing.checkpoint.temporaryTask as
        | { requestId?: unknown; fingerprint?: unknown; rootTaskId?: unknown }
        | undefined;
      if (
        (existing.parentTaskId ?? null) !== (parent?.id ?? null) ||
        existing.workspaceId !== parentSession.workspaceId ||
        this.childWorkRelation(existing.sessionId)?.parentAgentId !== owner.id ||
        marker?.requestId !== requestId ||
        marker?.fingerprint !== fingerprint ||
        marker?.rootTaskId !== rootTaskId
      )
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'This task request id already names different work.',
        );
    }

    const session = await this.temporaryTaskSession({
      workspaceId: parentSession.workspaceId,
      parentAgentId: owner.id,
      taskId,
      parentTaskId: parent?.id ?? null,
      rootTaskId,
      parentSessionId: parentSession.id,
      requestId,
      source,
      title: taskText.slice(0, 120),
      name: childName,
      model: parentSession.model,
    });
    await this.installManagementTools(session);
    let child!: HarnessTask;
    this.harness.transaction(() => {
      if (parent)
        this.assertTemporaryParentActive(parent.sessionId, parent.id, parent.workspaceId, owner.id);
      const existingChild = this.harness.store.get('task', taskId);
      if (existingChild) {
        const marker = existingChild.checkpoint.temporaryTask as
          | { requestId?: unknown; fingerprint?: unknown; rootTaskId?: unknown }
          | undefined;
        if (
          (existingChild.parentTaskId ?? null) !== (parent?.id ?? null) ||
          existingChild.workspaceId !== parentSession.workspaceId ||
          existingChild.agentId !== session.agentId ||
          marker?.requestId !== requestId ||
          marker?.fingerprint !== fingerprint ||
          marker?.rootTaskId !== rootTaskId
        )
          throw new AgentRuntimeError(
            'INVALID_COMMAND',
            'This task request id already names different work.',
          );
        child = existingChild;
        return;
      }
      // Consumers own capacity policy. Parent cancellation remains a transactional admission check.
      child = this.harness.prepare(this.workBinding(session), {
        id: taskId,
        title: taskText,
        origin: 'delegated',
        parentTaskId: parent?.id ?? null,
        requestedByAgentId: owner.id,
        checkpoint: { temporaryTask: { requestId, fingerprint, rootTaskId } },
      });
    });
    if (
      child.sessionId !== session.id ||
      (child.parentTaskId ?? null) !== (parent?.id ?? null) ||
      child.agentId !== session.agentId ||
      child.workspaceId !== owner.workspaceId
    )
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'Temporary Task and Session bindings disagree.',
      );
    if (['succeeded', 'failed', 'cancelled'].includes(child.status)) {
      return { taskId, sessionId: session.id, status: child.status };
    }
    if (child.status === 'queued') {
      void this.executeTemporaryTask(session, taskId, taskText).catch((error) => {
        const latest = this.harness.store.get('task', taskId);
        if (latest && !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(latest.status))
          this.harness.finishTask(
            taskId,
            'failed',
            error instanceof Error ? error.message : String(error),
          );
        void this.reportTemporaryTask(taskId);
      });
    }
    return {
      taskId,
      sessionId: session.id,
      status: this.harness.store.get('task', taskId)?.status ?? child.status,
    };
  }

  private temporaryTaskSession(input: TemporaryTaskSessionInput): Promise<MiaoAgentSession> {
    return this.temporaryNames.run(input.workspaceId, () => this.temporaryTaskSessionLocked(input));
  }

  private async temporaryTaskSessionLocked(
    input: TemporaryTaskSessionInput,
  ): Promise<MiaoAgentSession> {
    const bindings = allHarnessRecords(this.harness.store, 'journal', {
      workspaceId: input.workspaceId,
      journalTypes: ['session.task-work'],
    }).filter(
      (record) =>
        record.type === 'session.task-work' &&
        record.data.taskId === input.taskId &&
        record.data.parentTaskId === input.parentTaskId &&
        record.data.rootTaskId === input.rootTaskId,
    );
    const sessions = await this.manager.listSessions();
    for (const binding of bindings) {
      const existing = sessions.find(
        (item) =>
          item.id === binding.sessionId &&
          item.agentId === binding.agentId &&
          item.workspaceId === input.workspaceId,
      );
      if (!existing?.agentId) continue;
      const identity = await this.agents.get(existing.agentId);
      const relation = this.childWorkRelation(existing.id);
      if (
        !identity ||
        (identity.id !== input.parentAgentId && identity.parentAgentId !== input.parentAgentId) ||
        (relation &&
          (relation.parentAgentId !== input.parentAgentId ||
            relation.parentSessionId !== input.parentSessionId))
      )
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The retained child has a different parent identity.',
        );
      this.registerChildWorkRelation(existing, {
        parentAgentId: input.parentAgentId,
        parentTaskId: input.parentTaskId,
        parentSessionId: input.parentSessionId,
        kind: 'temporary',
        taskId: input.taskId,
        externalTaskId: null,
        source: input.source,
        requestId: input.requestId,
        title: input.title,
      });
      await this.manager.restoreSession(existing.id);
      return existing;
    }
    // Stable allocation survives a crash between identity creation and Session/journal persistence.
    const identityId = `ag_child_${createHash('sha256').update(`${input.workspaceId}\0${input.parentAgentId}\0${input.taskId}`).digest('hex').slice(0, 40)}`;
    const existingIdentity = await this.agents.get(identityId);
    if (existingIdentity && input.name && existingIdentity.name !== input.name)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The retained child has a different name.',
      );
    const children = allHarnessRecords(this.harness.store, 'journal', {
      workspaceId: input.workspaceId,
      journalTypes: ['session.child-work'],
    });
    const identities = await this.agents.list(input.workspaceId);
    const usedNames = new Set(
      identities
        .filter((identity) => {
          if (identity.id === identityId) return false;
          const relations = children.filter(
            (child) => child.agentId === identity.id && child.data.parentAgentId !== identity.id,
          );
          return (
            relations.length === 0 ||
            relations.some((child) => !this.childWork.isUnloaded(child.sessionId))
          );
        })
        .map((identity) => identity.name.toLocaleLowerCase('en-US')),
    );
    if (!existingIdentity && input.name && usedNames.has(input.name.toLocaleLowerCase('en-US')))
      throw new AgentRuntimeAdmissionError('INVALID_COMMAND', 'That child name is already in use.');
    const childIdentity = this.agents.create({
      id: identityId,
      workspaceId: input.workspaceId,
      parentAgentId: input.parentAgentId,
      bindingId: null,
      name: existingIdentity?.name ?? input.name ?? chooseTemporaryAgentName(usedNames),
    });
    const session = await this.manager.createSession({
      workspaceId: input.workspaceId,
      agentId: childIdentity.id,
      title: input.title,
      model: input.model,
    });
    this.harness.journal(this.workBinding(session), 'session.task-work', {
      taskId: input.taskId,
      parentTaskId: input.parentTaskId,
      rootTaskId: input.rootTaskId,
      parentAgentId: input.parentAgentId,
      parentSessionId: input.parentSessionId,
    });
    this.registerChildWorkRelation(session, {
      parentAgentId: input.parentAgentId,
      parentTaskId: input.parentTaskId,
      parentSessionId: input.parentSessionId,
      kind: 'temporary',
      taskId: input.taskId,
      externalTaskId: null,
      source: input.source,
      requestId: input.requestId,
      title: input.title,
    });
    return session;
  }

  private async executeTemporaryTask(
    session: MiaoAgentSession,
    taskId: string,
    taskText: string,
  ): Promise<void> {
    const task = this.harness.store.get('task', taskId);
    if (!task || task.sessionId !== session.id || task.status !== 'queued') return;
    try {
      this.assertTemporaryTaskAdmission(session.id, task.id, task.parentTaskId ?? null);
    } catch {
      this.harness.cancelTask(task.id);
      return;
    }
    await this.manager.prompt(session.id, temporaryTaskBrief(taskText));
    if (this.manager.hasSession(session.id)) await this.manager.getAgent(session.id).waitForIdle();
    const settled = this.harness.store.get('task', taskId);
    // Host admission can reject before it creates a neutral Execution. The Agent prompt boundary may
    // still resolve after recording an Agent error, leaving the durable Runtime Task queued.
    // Close only this known no-Execution failure; never infer success or retry the prompt.
    // Reporting is not done here: the Task's own settlement tells the parent, so a run resumed by a
    // message from the parent is reported exactly like the first one.
    if (
      settled &&
      !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(settled.status) &&
      this.harness.store.list('execution', { taskId, workspaceId: settled.workspaceId, limit: 1 })
        .length === 0
    ) {
      const state = this.manager.hasSession(session.id)
        ? this.manager.getState(session.id)
        : undefined;
      if (state?.error)
        this.harness.finishTask(taskId, 'failed', state.error.message, {
          code: state.error.code,
          message: state.error.message,
        });
    }
  }

  /** What a temporary Miao is told about itself. It never sees the user; its parent is its only audience. */

  private readonly temporaryReports = new Set<string>();
  private async reportTemporaryTask(taskId: string): Promise<void> {
    const task = this.harness.store.get('task', taskId);
    if (
      !task ||
      (!task.checkpoint.temporaryTask && !task.checkpoint.childMessage) ||
      task.checkpoint.reportedAt ||
      (task.status !== 'succeeded' &&
        task.status !== 'failed' &&
        task.status !== 'cancelled' &&
        task.status !== 'interrupted')
    )
      return;
    if (this.temporaryReports.has(taskId)) return;
    this.temporaryReports.add(taskId);
    try {
      const relation = this.childWorkRelation(task.sessionId);
      const sessions = await this.manager.listSessions();
      const parentSession = relation?.parentSessionId
        ? sessions.find(
            (item) =>
              item.id === relation.parentSessionId &&
              item.workspaceId === task.workspaceId &&
              item.agentId === relation?.parentAgentId,
          )
        : undefined;
      const childSession = sessions.find((item) => item.id === task.sessionId);
      if (task.parentTaskId)
        this.events.emit({
          type: 'temporary-task-report',
          at: this.now(),
          workspaceId: task.workspaceId,
          agentId: task.agentId ?? '',
          parentTaskId: task.parentTaskId,
          taskId: task.id,
          sessionId: task.sessionId,
          status: task.status,
          summary: temporaryTaskReportSummary(),
          needsReview: task.status !== 'succeeded' || Boolean(task.failure),
        });
      // A parent whose conversation is gone has no one left to hear it; the record stays on the Task.
      if (parentSession && childSession) {
        const body = temporaryTaskReport({
          taskId: task.id,
          status: task.status,
          failureMessage: task.failure?.message,
          result: task.result,
          resultLimit: TEMPORARY_REPORT_LIMIT,
        });
        await this.deliverChildNotice(
          childSession,
          parentSession,
          `temporary-task-report:${task.id}`,
          task.id,
          body,
        );
      }
      this.harness.checkpoint(task.id, { reportedAt: this.now() });
    } finally {
      this.temporaryReports.delete(taskId);
    }
  }

  /** Who is speaking, resolved from the verified Session and its Agent, never from tool arguments. */
  private async messageSender(
    session: MiaoAgentSession,
    taskId: string | null,
  ): Promise<AgentMessageSender> {
    return this.messages.sender(session, taskId);
  }

  /** Resolve authenticated caller claims against framework-owned identity and live execution. */
  async authenticatedInputSender(
    agentId: string,
    sessionId: string,
    targetWorkspaceId: string,
  ): Promise<AgentMessageSender> {
    const session = (await this.manager.listSessions()).find((item) => item.id === sessionId);
    const identity = await this.agents.get(agentId);
    if (
      !session ||
      session.agentId !== agentId ||
      session.workspaceId !== targetWorkspaceId ||
      !identity ||
      identity.id !== agentId ||
      identity.workspaceId !== targetWorkspaceId ||
      identity.status !== 'active'
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The authenticated Agent identity or Session is unavailable.',
      );
    const context = this.harness.context(sessionId);
    const execution = context ? this.harness.store.get('execution', context.executionId) : null;
    const live = this.manager.hasSession(sessionId)
      ? this.manager.getAgent(sessionId).inputStatus()
      : null;
    const taskId =
      context &&
      execution &&
      context.binding.sessionId === sessionId &&
      context.binding.agentId === agentId &&
      context.binding.workspaceId === targetWorkspaceId &&
      execution.taskId === context.taskId &&
      execution.sessionId === sessionId &&
      execution.agentId === agentId &&
      execution.workspaceId === targetWorkspaceId &&
      execution.status === 'running' &&
      live?.running &&
      live.runId &&
      execution.runtimeRunId === live.runId
        ? context.taskId
        : null;
    return this.messageSender(session, taskId);
  }

  /** The one way a Miao talks to another: a message queued into the recipient Session's input queue.
   * Delivery mode, durability, ordering and idempotency are the queue's, shared with the user's
   * own messages; the recipient sees who sent it. */
  private async sendAgentMessage(input: {
    requestId: string;
    sender: AgentMessageSender;
    toSessionId: string;
    mode: 'queue' | 'steer';
    text: string;
    replyHint?: string;
    prewrapped?: boolean;
  }): Promise<import('../foundation/contracts/index').AgentSendReceipt> {
    return this.messages.send(input);
  }

  /** Freeze the whole envelope before enqueue so a crash or rename cannot change an idempotent delivery. */
  private async deliverChildNotice(
    child: MiaoAgentSession,
    parent: MiaoAgentSession,
    requestId: string,
    taskId: string | null,
    body: string,
  ): Promise<void> {
    return this.messages.deliverChildNotice(child, parent, requestId, taskId, body);
  }

  /** The Task a received Miao message belongs to: its sender's parent Task when that is this
   * session's own open Task, otherwise a delivery Task of its own. A Task already waiting on the
   * user is never resumed by someone else's message; its question stays answerable. */
  private admitAgentMessage(record: MiaoAgentSession, sender: AgentMessageSender): HarnessTask {
    return this.messages.admitMessage(record, sender);
  }

  /** A batch has one recipient Task; no individual sender can claim the others' work. */
  private admitAgentBatch(
    record: MiaoAgentSession,
    messages: readonly AgentQueuedInput[],
  ): HarnessTask {
    return this.messages.admitBatch(record, messages);
  }

  /** Admission runs inside the child's durable queue, not in the sending parent's turn.
   * A new round retains the same child/context without reopening a terminal work record. */
  private admitChildMessage(
    record: MiaoAgentSession,
    sender: AgentMessageSender,
    inputId: string,
    text: string,
  ): HarnessTask {
    return this.messages.admitChildMessage(record, sender, inputId, text);
  }

  private assertChildMessageAdmission(
    sessionId: string,
    taskId: string,
    parentSessionId: string,
  ): void {
    this.messages.assertChildMessageAdmission(sessionId, taskId, parentSessionId);
  }

  private childId(workspaceId: string, sessionId: string): string {
    return this.childWork.childId(workspaceId, sessionId);
  }

  /** childId addresses a retained Miao; historical taskId remains a compatible lookup key. */
  private childTarget(
    parentSessionId: string,
    targetId: string,
  ): { sessionId: string; task: HarnessTask | null } | null {
    return this.childWork.target(parentSessionId, targetId);
  }

  /** Read-only checks before a child message can checkpoint or enqueue anything. */
  private async assertMessageTargetAdmission(
    child: MiaoAgentSession,
    targetSessionId: string,
  ): Promise<void> {
    return this.messages.assertMessageTargetAdmission(child, targetSessionId);
  }

  /** Child -> parent. A question the child needs answered marks the child as waiting on its parent. */
  private async messageTemporaryParent(
    sessionId: string,
    requestId: string,
    text: string,
    expectReply: boolean,
  ): Promise<{ delivered: true; expectReply: boolean }> {
    const binding = this.temporaryTaskBindingForSession(sessionId);
    if (!binding)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'Only a temporary task can message a parent.',
      );
    let task: HarnessTask;
    try {
      task = this.assertTemporaryTaskAdmission(sessionId, binding.taskId, binding.parentTaskId);
    } catch (error) {
      if (error instanceof AgentRuntimeError)
        throw new AgentRuntimeAdmissionError(error.code, error.message, error.details);
      throw error;
    }
    const relation = this.childWorkRelation(sessionId);
    const parentSessionId = relation?.parentSessionId;
    const child = (await this.manager.listSessions()).find((item) => item.id === sessionId);
    if (!child || !parentSessionId)
      throw new AgentRuntimeAdmissionError(
        'SESSION_NOT_FOUND',
        'The temporary conversation or its parent is unavailable.',
      );
    await this.assertMessageTargetAdmission(child, parentSessionId);
    if (expectReply)
      this.harness.checkpoint(task.id, { awaitingParent: { requestId, at: this.now() } });
    await this.sendAgentMessage({
      requestId: `temporary-message:${task.id}:${requestId}`,
      sender: await this.messageSender(child, task.id),
      toSessionId: parentSessionId,
      mode: 'steer',
      text,
      replyHint: parentReplyHint(task.id, expectReply),
    });
    return { delivered: true, expectReply };
  }

  private async messageChildParent(
    sessionId: string,
    requestId: string,
    text: string,
    expectReply: boolean,
  ): Promise<{ delivered: true; expectReply: boolean }> {
    const binding = this.temporaryTaskBindingForSession(sessionId);
    if (binding) return this.messageTemporaryParent(sessionId, requestId, text, expectReply);
    const relation = this.childWorkParent(sessionId);
    const child = (await this.manager.listSessions()).find((item) => item.id === sessionId);
    if (!relation || !child || relation.kind !== 'routine')
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'This session has no registered parent conversation.',
      );
    await this.assertMessageTargetAdmission(child, relation.parentSessionId);
    const task = this.harness.currentTask(sessionId);
    if (
      expectReply &&
      task &&
      !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status)
    )
      this.harness.checkpoint(task.id, { awaitingParent: { requestId, at: this.now() } });
    await this.sendAgentMessage({
      requestId: `child-message:${sessionId}:${requestId}`,
      sender: await this.messageSender(child, task?.id ?? null),
      toSessionId: relation.parentSessionId,
      mode: 'steer',
      text,
      replyHint: childReplyHint(task?.id ?? sessionId, expectReply),
    });
    return { delivered: true, expectReply };
  }

  /** Parent -> retained child Session, regardless of the previous work round's outcome. */
  private async messageTemporaryTask(
    sessionId: string,
    requestId: string,
    childTaskId: string,
    text: string,
    mode: 'queue' | 'steer',
  ): Promise<{
    delivered: true;
    applied: string;
    childId: string;
    sessionId: string;
    taskId: string | null;
  }> {
    const target = this.childTarget(sessionId, childTaskId);
    if (!target)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The requested Task is outside this Miao conversation.',
      );
    // A parent message and an unload share the same child lifecycle lock. The outbox
    // cannot be written against a child while its channel is being released.
    return this.childLifecycle.run(target.sessionId, () =>
      this.messageTemporaryTaskLocked(sessionId, requestId, childTaskId, text, mode),
    );
  }

  private async messageTemporaryTaskLocked(
    sessionId: string,
    requestId: string,
    childTaskId: string,
    text: string,
    mode: 'queue' | 'steer',
  ): Promise<{
    delivered: true;
    applied: string;
    childId: string;
    sessionId: string;
    taskId: string | null;
  }> {
    const parent = this.harness.currentTask(sessionId),
      session = await this.validateOwnerSession(sessionId).catch(() => null);
    if (
      !session?.agentId ||
      (parent && (parent.workspaceId !== session.workspaceId || parent.agentId !== session.agentId))
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The parent conversation is unavailable.',
      );
    const target = this.childTarget(sessionId, childTaskId);
    const childSession = target
      ? (await this.manager.listSessions()).find((row) => row.id === target.sessionId)
      : null;
    if (
      !target ||
      !childSession ||
      childSession.workspaceId !== session.workspaceId ||
      this.childWorkRelation(target.sessionId)?.parentAgentId !== session.agentId ||
      childSession.agentId !== this.childWorkRelation(target.sessionId)?.ownerAgentId ||
      (target.task && !target.task.checkpoint.temporaryTask && !target.task.checkpoint.childWork)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The requested Task is outside this Miao conversation.',
      );
    if (this.childWork.isUnloaded(target.sessionId) || this.childWork.isUnloading(target.sessionId))
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'This child was unloaded; its saved result remains readable.',
      );
    const childId = this.childId(session.workspaceId, target.sessionId);
    const deliveryId = `task-message:${sessionId}:${childId}:${requestId}`;
    let saved = allHarnessRecords(this.harness.store, 'journal', {
      sessionId,
      journalTypes: ['session.parent-child-outbox'],
    }).find((row) => row.data.requestId === deliveryId);
    if (
      saved &&
      (saved.data.sourceText !== text ||
        (saved.data.mode !== mode && !(saved.data.mode === 'queue' && mode === 'steer')) ||
        saved.data.childId !== childId)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'This parent message request already names different content.',
      );
    if (!saved) {
      const sender = await this.messageSender(session, parent?.id ?? null);
      const owner = await this.agents.get(session.agentId);
      const role = sender.role === 'manager' ? 'Manager Miao' : 'Store Miao';
      const wrapped = miaoNotice(
        `Message from ${role} (${owner?.name?.trim() || session.agentId}):\n${text}\n\nIf you need a reply or have a question, use agent_message_parent to reply to your parent.`,
      );
      this.harness.journal(this.workBinding(session), 'session.parent-child-outbox', {
        requestId: deliveryId,
        childId,
        childSessionId: target.sessionId,
        sourceText: text,
        mode,
        sender,
        text: wrapped,
      });
      saved = allHarnessRecords(this.harness.store, 'journal', {
        sessionId,
        journalTypes: ['session.parent-child-outbox'],
      }).find((row) => row.data.requestId === deliveryId);
    }
    const sender = AgentMessageSenderSchema.parse(saved?.data.sender);
    if (
      !saved ||
      saved.data.childSessionId !== target.sessionId ||
      sender.sessionId !== sessionId ||
      sender.agentId !== session.agentId ||
      typeof saved.data.text !== 'string'
    )
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The persisted parent message binding is invalid.',
      );
    const receipt = await this.sendAgentMessage({
      requestId: deliveryId,
      sender,
      toSessionId: target.sessionId,
      mode: saved.data.mode === 'queue' ? 'queue' : 'steer',
      text: saved.data.text,
      prewrapped: true,
    });
    return {
      delivered: true,
      applied: receipt.applied,
      childId,
      sessionId: target.sessionId,
      taskId: this.harness.currentTask(target.sessionId)?.id ?? null,
    };
  }

  private async readTemporaryTaskReport(
    sessionId: string,
    requestId: string,
    childTaskId: string,
  ): Promise<unknown> {
    const session = await this.validateOwnerSession(sessionId).catch(() => null);
    if (!session?.agentId)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The parent conversation is unavailable.',
      );
    let child = this.childTarget(sessionId, childTaskId)?.task ?? null;
    const relation = child ? this.childWorkRelation(child.sessionId) : null;
    const sameSessionChild =
      relation?.parentSessionId === sessionId &&
      (relation.kind === 'temporary' || relation.kind === 'routine');
    if (
      !child ||
      child.workspaceId !== session.workspaceId ||
      relation?.parentAgentId !== session.agentId ||
      !sameSessionChild ||
      !(child.checkpoint.temporaryTask || child.checkpoint.childWork === true)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The requested Task is outside this Miao conversation.',
      );
    child = this.reconcileChildWorkTask(child);
    if (!['succeeded', 'failed', 'cancelled', 'interrupted'].includes(child.status))
      return {
        taskId: child.id,
        status: child.status,
        complete: false,
        message: 'The child work has not delivered its final report.',
      };
    return {
      taskId: child.id,
      parentTaskId: child.parentTaskId,
      status: child.status,
      summary: temporaryReportSummary(child),
      failure: child.failure ?? null,
      complete: child.result.length <= TEMPORARY_REPORT_LIMIT,
    };
  }

  /** Durable session relation is authoritative for discovery, including while the parent has no Task. */
  async listChildWork(sessionId: string, includeUnloaded = false) {
    return this.childWork.list(sessionId, includeUnloaded);
  }

  childWorkParent(
    sessionId: string,
  ): { parentSessionId: string; kind: 'temporary' | 'routine' } | null {
    return this.childWork.parent(sessionId);
  }

  setChildWorkHost(host: ChildWorkHost): () => void {
    this.assertActive();
    return this.childWork.setHost({
      stop: (taskId) => host.stop(taskId),
      canUnload: (taskId) => host.canUnload(taskId),
      ...(host.settlement ? { settlement: (taskId: string) => host.settlement!(taskId) } : {}),
      recover: (task, settled) =>
        host.recover?.(task, settled) ?? this.sessionDomain.recoverTask(task, settled),
    });
  }

  private reconcileChildWorkTask(task: HarnessTask): HarnessTask {
    return this.childWork.reconcile(task);
  }

  isChildWorkUnloaded(sessionId: string): boolean {
    return this.childWork.isUnloaded(sessionId);
  }

  async manageChildWork(
    parentSessionId: string,
    taskId: string,
    action: 'stop' | 'unload',
    reason: string,
    precondition?: { taskId: string; taskRevision: number; inputRevision: number },
  ): Promise<unknown> {
    this.assertActive();
    const target = this.childTarget(parentSessionId, taskId);
    if (!target)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The child is outside this parent conversation.',
      );
    return this.childLifecycle.run(target.sessionId, () =>
      this.manageChildWorkLocked(parentSessionId, taskId, action, reason, precondition),
    );
  }

  private async reconcileParentMessageEffects(
    child: MiaoAgentSession,
    parent: MiaoAgentSession,
  ): Promise<void> {
    if (!child.agentId || !parent.agentId) return;
    const relation = this.childWork.relation(child.id);
    if (
      !relation ||
      relation.ownerAgentId !== child.agentId ||
      relation.parentAgentId !== parent.agentId ||
      relation.parentSessionId !== parent.id ||
      child.workspaceId !== parent.workspaceId
    )
      return;
    const input = await this.manager.persistedInputJournalSnapshot(parent.id);
    if (!input || input.state.sessionId !== parent.id) return;
    for (const task of allHarnessRecords(this.harness.store, 'task', { sessionId: child.id })) {
      if (task.workspaceId !== child.workspaceId || task.agentId !== child.agentId) continue;
      const rows = allHarnessRecords(this.harness.store, 'journal', { taskId: task.id });
      for (const effect of this.harness.unresolvedEffects(task.id)) {
        const started = rows.find(
          (row) =>
            row.type === 'tool.started' &&
            row.executionId === effect.executionId &&
            row.data.invocationId === effect.invocationId &&
            row.data.toolName === 'agent_message_parent' &&
            row.data.contract === null &&
            row.data.effect === 'unknown' &&
            !row.data.plugin,
        );
        const completed = rows.find(
          (row) =>
            row.type === 'tool.completed' &&
            row.executionId === effect.executionId &&
            row.data.invocationId === effect.invocationId &&
            row.data.toolName === 'agent_message_parent' &&
            row.data.resultStatus === 'returned' &&
            row.data.late !== true,
        );
        if (!started || !completed) continue;
        const keys = [
          `temporary-message:${task.id}:${effect.invocationId}`,
          `child-message:${child.id}:${effect.invocationId}`,
        ];
        const entries = keys.flatMap((key) =>
          input.receipts[key] ? [input.receipts[key]!.receipt] : [],
        );
        if (entries.length !== 1) continue;
        const receipt = entries[0]!;
        const sender = receipt.sender;
        if (
          receipt.sessionId !== parent.id ||
          receipt.source !== 'agent' ||
          !sender ||
          !('agentId' in sender) ||
          sender.agentId !== child.agentId ||
          sender.sessionId !== child.id ||
          sender.taskId !== task.id ||
          !input.delivered.includes(receipt.inputId)
        )
          continue;
        this.harness.journal(
          task,
          'tool.reconciled',
          {
            authority: 'miao.agent.parent-delivery/1',
            invocationId: effect.invocationId,
            taskId: task.id,
            inputId: receipt.inputId,
            parentSessionId: parent.id,
          },
          task.id,
          effect.executionId,
        );
      }
    }
  }

  private async manageChildWorkLocked(
    parentSessionId: string,
    taskId: string,
    action: 'stop' | 'unload',
    reason: string,
    precondition?: { taskId: string; taskRevision: number; inputRevision: number },
  ): Promise<unknown> {
    const parent = (await this.manager.listSessions()).find(
      (session) => session.id === parentSessionId,
    );
    const target = this.childTarget(parentSessionId, taskId);
    let task = target ? (this.harness.currentTask(target.sessionId) ?? target.task) : null;
    const relation = task ? this.childWorkParent(task.sessionId) : null;
    if (
      !parent?.agentId ||
      !task ||
      task.workspaceId !== parent.workspaceId ||
      this.childWorkRelation(task.sessionId)?.parentAgentId !== parent.agentId ||
      relation?.parentSessionId !== parentSessionId ||
      !(task.checkpoint.childWork || task.checkpoint.temporaryTask)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The child is outside this parent conversation.',
      );
    taskId = task.id;
    if (!reason.trim())
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'A user request or cleanup decision is required.',
      );
    const pendingUnload = this.childWork.pendingUnload(task.sessionId);
    if (pendingUnload) return pendingUnload;
    if (this.isChildWorkUnloaded(task.sessionId))
      return { taskId, sessionId: task.sessionId, unloaded: true, historyRetained: true };
    await this.manager.hasPendingInput(task.sessionId);
    const host = this.childWork.host;
    if (!host)
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The Host child lifecycle service is unavailable.',
      );
    if (action === 'unload') {
      const child = (await this.manager.listSessions()).find(
        (session) => session.id === task!.sessionId,
      );
      if (child) await this.reconcileParentMessageEffects(child, parent);
    }
    task = this.reconcileChildWorkTask(task);
    taskId = task.id;
    if (
      precondition &&
      (action !== 'unload' ||
        task.id !== precondition.taskId ||
        task.revision !== precondition.taskRevision)
    )
      throw new AgentRuntimeAdmissionError('INVALID_COMMAND', 'Child task changed before unload.');
    if (action === 'stop') {
      await this.stopTaskWork(taskId);
      if (this.childWork.hasExternalHost()) await host.stop(taskId);
      return {
        taskId,
        status: this.harness.store.get('task', taskId)?.status,
        unloaded: false,
        effectsSettled: host.canUnload(taskId),
      };
    }
    const childTasks = allHarnessRecords(this.harness.store, 'task', { sessionId: task.sessionId });
    const unresolved = childTasks.flatMap((row) => this.harness.unresolvedEffects(row.id));
    const pendingInput = await this.manager.hasPendingInput(task.sessionId);
    const activeTask = !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status);
    if (
      activeTask ||
      childTasks.some((row) => !host.canUnload(row.id) || !this.canUnloadTask(row.id)) ||
      pendingInput
    )
      return {
        taskId,
        accepted: false,
        unloaded: false,
        code: 'CHILD_NOT_SETTLED',
        message: activeTask
          ? 'The child still has active work; stop it before unloading.'
          : unresolved.length
            ? 'The child has unresolved tool effects; inspect their exact receipts before unloading.'
            : pendingInput
              ? 'The child has pending input; resolve its delivery before unloading.'
              : 'The child execution is still active or its settlement cannot be confirmed.',
      };
    if (
      this.manager.hasSession(task.sessionId) &&
      this.manager.getAgent(task.sessionId).isRunning()
    )
      return {
        taskId,
        accepted: false,
        unloaded: false,
        code: 'CHILD_STILL_RUNNING',
        message: 'Wait for the stopped work to settle.',
      };
    const operation = (async () => {
      let checkpointed = false;
      const markUnloaded = () => {
        const current = this.harness.currentTask(task.sessionId);
        if (
          precondition &&
          (!current ||
            current.id !== precondition.taskId ||
            current.revision !== precondition.taskRevision)
        )
          throw new AgentRuntimeAdmissionError(
            'INVALID_COMMAND',
            'Child task changed before unload.',
          );
        this.harness.checkpoint(task.id, {
          childUnloadedAt: this.now(),
          childUnloadReason: reason,
          childUnloadParentSessionId: parentSessionId,
        });
        checkpointed = true;
      };
      try {
        if (precondition) {
          await this.manager.unloadSession(task.sessionId, {
            expectedInputRevision: precondition.inputRevision,
            beforeRelease: markUnloaded,
          });
        } else {
          markUnloaded();
          await this.manager.unloadSession(task.sessionId);
        }
      } catch (error) {
        if (checkpointed) this.harness.checkpoint(task.id, { childUnloadedAt: null });
        throw error;
      }
      this.managementTools.delete(task.sessionId);
      this.events.emit({
        type: 'harness-task',
        at: this.now(),
        task: this.harness.store.get('task', task.id)!,
      });
      return { taskId, sessionId: task.sessionId, unloaded: true, historyRetained: true };
    })();
    return this.childWork.trackUnload(task.sessionId, operation);
  }

  private childWorkRelation(sessionId: string) {
    return this.childWork.relation(sessionId);
  }

  /** One persistent conversation per Agent. Concurrent callers share the same creation. */
  private async continuingSession(
    input: CreateAgentSessionInput & { agentId: string },
  ): Promise<MiaoAgentSession> {
    const key = `${input.workspaceId}:${input.agentId}`;
    const pending = this.sessionCreations.get(key);
    if (pending) return pending;
    const creation = (async () => {
      const businessSessions = this.application.continuingExclusions(
        input.workspaceId,
        input.agentId,
      );
      for (const routineSessionId of await this.sessionDomain.ids(input.workspaceId))
        businessSessions.add(routineSessionId);
      for (const taskSessionId of await this.temporaryTaskSessionIds(input.workspaceId))
        businessSessions.add(taskSessionId);
      const sessions = (await this.manager.listSessions())
        .filter(
          (session) =>
            session.workspaceId === input.workspaceId &&
            session.agentId === input.agentId &&
            !businessSessions.has(session.id),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
      const session =
        sessions.find(
          (item) => this.manager.hasSession(item.id) && this.manager.getAgent(item.id).isRunning(),
        ) ?? sessions[0];
      if (session) {
        await this.manager.restoreSession(session.id);
        return session;
      }
      return this.manager.createSession(input);
    })();
    this.sessionCreations.set(key, creation);
    try {
      return await creation;
    } finally {
      if (this.sessionCreations.get(key) === creation) this.sessionCreations.delete(key);
    }
  }

  /**
   * A store Agent is only worked with once its Store is ready. Its onboarding
   * Run is the exception, and that Run is prompted by the runtime directly.
   */
  private async assertSessionUsable(sessionId: string): Promise<void> {
    await this.assertPublicSession(sessionId);
    const session = (await this.manager.listSessions()).find((item) => item.id === sessionId);
    if (!session?.agentId) return;
    const agent = await this.agents.get(session.agentId);
    const business = this.application.assignedSession(session, agent);
    const research =
      (this.options.env ?? process.env).MIAO_AGENT_RESEARCH === '1' &&
      this.sessionPolicy.isolated(sessionId) &&
      allHarnessRecords(this.harness.store, 'journal', {
        workspaceId: session.workspaceId,
        sessionId,
        journalTypes: ['session.research'],
      }).length > 0;
    const developer =
      (this.options.env ?? process.env).MIAO_AGENT_DEV_CLI === '1' &&
      allHarnessRecords(this.harness.store, 'journal', {
        workspaceId: session.workspaceId,
        sessionId,
        journalTypes: ['session.dev-cli'],
      }).length > 0;
    if (!business && !research && !developer) {
      const continuing = await this.continuingSession({
        workspaceId: session.workspaceId,
        agentId: session.agentId,
      });
      if (continuing.id !== sessionId)
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'This Agent continues in its current conversation',
        );
    }
    await this.application.assertUsable(session, agent);
  }

  private deliverReport(delivery: HarnessDelivery): Promise<void> {
    return this.deliveryChains.run(delivery.sessionId, () => this.deliverReportNow(delivery));
  }

  private async deliverReportNow(delivery: HarnessDelivery): Promise<void> {
    if (this.deliveryInFlight.has(delivery.id) || delivery.status === 'delivered') return;
    const claimed = this.deliveries.claim(delivery.id);
    if (!claimed) return;
    this.deliveryInFlight.add(delivery.id);
    try {
      const session = await this.validateOwnerSession(delivery.sessionId);
      if (
        session.agentId !== delivery.recipientAgentId ||
        session.workspaceId !== delivery.workspaceId
      )
        throw new AgentRuntimeError('INVALID_COMMAND', 'Report recipient binding changed.');
      const restored = await this.manager.restoreSession(session.id);
      await this.installManagementTools(restored.session);
      const source = delivery.taskId ? this.harness.store.get('task', delivery.taskId) : null;
      // A recipient that is not running but still has an unanswered ask is waiting on the user (the ask was
      // restored after a restart, or its run ended). That must not swallow the report: the notice is saved in
      // its conversation and handled in a turn of its own, and the ask stays answerable alongside it.
      // A retry after a crash does not repeat a notification already persisted.
      const seen = restored.messages.some(
        (message) => message.role === 'notice' && miaoNotice(message.text) === delivery.text,
      );
      // The sender is the Miao whose Task produced this report. When it is known the report is an
      // ordinary message on the shared queue: exactly once per delivery id, ordered with everything
      // else the recipient is told, and attributed in its conversation.
      const sourceSession = source
        ? (await this.manager.listSessions()).find((item) => item.id === source.sessionId)
        : undefined;
      if (!seen && source && sourceSession && sourceSession.id !== session.id) {
        await this.sendAgentMessage({
          requestId: `report-delivery:${delivery.id}`,
          sender: await this.messageSender(sourceSession, source.id),
          toSessionId: session.id,
          mode: 'steer',
          text: delivery.text,
          prewrapped: true,
        });
        this.deliveries.delivered(delivery.id);
        return;
      }
      // Legacy deliveries without a verifiable sender cannot be turned into a
      // new host-authored message or replayed safely. Keep the outbox entry.
      if (!seen)
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'The report sender is unavailable; the saved delivery needs reconciliation.',
        );
      this.deliveries.delivered(delivery.id);
    } catch (error) {
      this.deliveries.failed(delivery.id, error);
      throw error;
    } finally {
      this.deliveryInFlight.delete(delivery.id);
    }
  }

  getToolAudits(): ToolCallAudit[] {
    return this.toolCallPolicy.audits();
  }

  health(): AgentRuntimeHealth {
    const memory = process.memoryUsage();
    return {
      pid: process.pid,
      uptimeMs: this.now() - this.startedAt,
      sessions: this.manager.sessionCount(),
      activeRuns: this.manager.activeRuns(),
      scopeRoot: this.appliedSettings?.scopeRoot,
      retry: this.appliedSettings?.retry,
      tools: [...this.tools.names(), ...this.sessionTools.names()].sort(),
      memory: {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
      },
      harness: { persistence: this.harness.durable ? 'persistent' : 'memory' },
      at: this.now(),
    };
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.manager.closeAdmission();
    this.disposal = (async () => {
      this.recovery.cancel();
      await this.recovery.drain();
      await this.asks.suspend();
      await Promise.allSettled(
        [...this.temporaryTaskCreations.values()].map((entry) => entry.promise),
      );
      for (const task of allHarnessRecords(this.harness.store, 'task')) {
        const binding = {
          workspaceId: task.workspaceId,
          agentId: task.agentId,
          sessionId: task.sessionId,
          taskId: task.id,
          executionId:
            typeof task.checkpoint.neutralExecutionId === 'string'
              ? task.checkpoint.neutralExecutionId
              : typeof task.checkpoint.lastExecutionId === 'string'
                ? task.checkpoint.lastExecutionId
                : null,
          generation: this.serviceGeneration,
        };
        if (binding.executionId)
          for (const host of this.executionResources) await host.revoke(binding, 'Service closing');
      }
      const pluginClosing = this.plugins.close();
      await this.manager.disposeAll();
      for (const task of allHarnessRecords(this.harness.store, 'task')) {
        const binding = {
          workspaceId: task.workspaceId,
          agentId: task.agentId,
          sessionId: task.sessionId,
          taskId: task.id,
          executionId:
            typeof task.checkpoint.neutralExecutionId === 'string'
              ? task.checkpoint.neutralExecutionId
              : typeof task.checkpoint.lastExecutionId === 'string'
                ? task.checkpoint.lastExecutionId
                : null,
          generation: this.serviceGeneration,
        };
        if (binding.executionId)
          for (const host of this.executionResources) {
            await host.drain(binding);
            await host.release(binding);
          }
      }
      this.childWork.clearHost();
      this.executionResources.clear();
      // Mark only attempts left unsettled after native runs and tools have drained.
      this.harness.recover();
      await pluginClosing;
      this.events.clear();
      this.sessionPolicy.dispose();
    })();
    return this.disposal;
  }

  toError(error: unknown): ReturnType<typeof toMiaoError> {
    return toMiaoError(error);
  }
}
