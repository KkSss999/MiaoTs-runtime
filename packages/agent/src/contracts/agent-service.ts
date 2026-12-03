import type { AgentMessage } from '../foundation/contracts/agent-protocol';
import type {
  InlineResultDocument,
  InlineResultRef,
  InlineHtmlDocument,
} from '../foundation/contracts/index';
import type { MiaoAgentEvent } from '../foundation/contracts/agent/events';
import type { ImageContent, ModelThinkingLevel } from '../foundation/contracts/model-protocol';
import type { AgentImage } from '../foundation/contracts/agent/image';
import type {
  AgentId,
  ExecutionId,
  ProcessGeneration,
  SessionId,
  TaskId,
  WorkspaceId,
} from './identity';
import type { ModelIdentity } from './model';
import type { ResultEffect } from './capabilities';
import type {
  AgentInputSender,
  AgentMessageSource,
  AgentQueuedInput,
} from '../foundation/contracts/agent/input-queue';
import type {
  CompactionMarker,
  ContextManifestEntry,
  ContextSource,
  ContextSourcesSnapshot,
} from './context';
export type {
  AgentInputSender,
  AgentHostSender,
  AgentMessageSender,
  AgentMessageSource,
} from '../foundation/contracts/agent/input-queue';

export const AGENT_SERVICE_PROTOCOL = 1 as const;
export type AgentServiceRevision = number;
/** Returned only by the trusted service authentication adapter, never read from a request payload. */
export type AgentServiceCaller =
  | { readonly kind: 'host'; readonly hostId: string; readonly label: string }
  | { readonly kind: 'agent'; readonly agentId: AgentId; readonly sessionId: SessionId };
export type AgentTaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_owner'
  | 'waiting_children'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';
export interface AgentServiceFailure {
  readonly code: string;
  readonly message: string;
}
export interface AgentModelSelection extends ModelIdentity {
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly maxOutputTokens?: number;
}
export interface AgentIdentitySnapshot {
  readonly agentId: AgentId;
  readonly workspaceId: WorkspaceId;
  readonly parentAgentId: AgentId | null;
  /** Opaque Host binding; null means this identity is not bound. */
  readonly bindingId?: string | null;
  readonly name: string;
  readonly status: 'active' | 'paused';
  readonly revision: AgentServiceRevision;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface AgentSessionReference {
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId | null;
  readonly sessionId: SessionId;
}
/** Safe discovery metadata; provider locators, source paths and instruction bodies stay private. */
export interface AgentSkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly version: number;
  readonly modelInvocable: boolean;
  readonly userInvocable: boolean;
}
/** A fresh source preview, never a replacement for an existing Task's pinned catalogue. */
export interface AgentSkillCataloguePreview extends AgentSessionReference {
  readonly digest: string;
  readonly refreshedAt: number;
  readonly taskId: TaskId | null;
  readonly taskPinned: boolean;
  readonly skills: readonly AgentSkillSummary[];
  readonly issueCount: number;
}
export interface AgentSessionSnapshot extends AgentSessionReference {
  readonly title: string | null;
  readonly model: AgentModelSelection;
  readonly revision: AgentServiceRevision;
  readonly loaded: boolean;
  readonly running: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface AgentTaskReference extends AgentSessionReference {
  readonly taskId: TaskId;
  readonly executionId: ExecutionId | null;
}
export interface AgentTaskTarget extends AgentTaskReference {
  readonly expectedRevision: AgentServiceRevision;
}
export interface AgentTaskSnapshot extends AgentTaskReference {
  readonly parentTaskId: TaskId | null;
  readonly requestedByAgentId: AgentId | null;
  readonly title: string;
  readonly status: AgentTaskStatus;
  /** The latest conversation response settled while an earlier effect still needs verification. */
  readonly effectRecoveryPending?: boolean;
  readonly revision: AgentServiceRevision;
  readonly result: string | null;
  readonly failure: AgentServiceFailure | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface AgentExecutionSnapshot extends AgentTaskReference {
  readonly executionId: ExecutionId;
  readonly attempt: number;
  readonly revision: AgentServiceRevision;
  readonly status:
    | 'running'
    | 'waiting_owner'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'interrupted';
  readonly failure: AgentServiceFailure | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
/** Child instance and executing principal are distinct from its owner and exact parent conversation. */
export interface AgentChildReference {
  readonly workspaceId: WorkspaceId;
  readonly childId: string;
  readonly ownerAgentId: AgentId;
  readonly sessionId: SessionId;
  readonly parentAgentId: AgentId;
  readonly parentSessionId: SessionId;
  readonly parentTaskId: TaskId | null;
}
export interface AgentChildTarget extends AgentChildReference {
  readonly expectedRevision: AgentServiceRevision;
}
export interface AgentChildSnapshot extends AgentChildReference {
  readonly kind: 'temporary' | 'routine';
  /** Old retained sessions may share a principal; that compatibility state is never reported as independent. */
  readonly identityMode: 'independent' | 'legacy-shared';
  readonly initialTaskId: TaskId | null;
  readonly currentTaskId: TaskId | null;
  readonly title: string;
  /**
   * The tools this child was given, or `null` when that is not known.
   *
   * `null` and `[]` are different facts: a child that never assembled a prompt, or one whose
   * history cannot be read, has an unknown surface — not an empty one. `toolsSource` says whether
   * the list came from the live plan or the assembled record, and `toolsTaskId` /
   * `toolsAssembledAt` say which round it belongs to.
   */
  readonly tools: readonly string[] | null;
  readonly toolsSource: 'live' | 'persisted' | 'unknown';
  readonly toolsTaskId: TaskId | null;
  readonly toolsAssembledAt: number | null;
  readonly loaded: boolean;
  readonly unloaded: boolean;
  readonly revision: AgentServiceRevision;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface AgentQuarantinedInput extends AgentSessionReference {
  readonly inputId: string;
  readonly requestId: string | null;
  readonly text: string;
  readonly images: readonly ImageContent[];
  readonly source: 'owner' | 'agent' | 'host';
  readonly sender: AgentInputSender | null;
  readonly createdAt: number;
  readonly reason: 'unknown_delivery' | 'dispatch_unconfirmed';
  readonly batchInputIds: readonly string[];
}

export interface AgentInputSnapshot extends AgentSessionReference {
  readonly deliveryTarget?: AgentSessionReference;
  readonly transfer?: {
    readonly status: 'current' | 'transferred';
    readonly requestId: string | null;
  };
  readonly migrationHolds?: readonly string[];
  readonly revision: AgentServiceRevision;
  readonly paused: string | null;
  readonly writeInFlight: boolean;
  /** Null or absent means the journal could not establish dispatch recovery facts. */
  readonly recovery?: {
    /** Persisted dispatch may already have crossed the admission boundary. */
    readonly dispatchInputIds: readonly string[];
    /** Answers retained separately until their original delivery is proven. */
    readonly heldOwnerAnswerInputIds: readonly string[];
    /** Migrated inputs whose earlier delivery cannot be established. */
    readonly unknownDeliveryInputIds?: readonly string[];
    /**
     * Inputs taken out of the queue because their delivery cannot be established. They are
     * still held by this Session and are never replayed. Their historical effects remain unknown.
     */
    readonly quarantinedInputIds?: readonly string[];
    readonly quarantinedInputs?: readonly AgentQuarantinedInput[];
  } | null;
  readonly pending: readonly {
    readonly inputId: string;
    readonly requestId: string;
    readonly text: string;
    readonly kind: 'queue' | 'steer';
    /** Absent on older services; it never proves that delivery is safe to repeat. */
    readonly deliveryState?: 'pending' | 'unknown';
    /** Whether the saved pending input is tied to its Session; null or absence means unknown. */
    readonly sessionBound?: boolean | null;
    readonly createdAt: number;
    readonly updatedAt: number | null;
    readonly runId: string | null;
    readonly source: 'owner' | 'agent' | 'host';
    readonly images?: readonly ImageContent[];
    readonly senderAgentId: AgentId | null;
    readonly senderSessionId: SessionId | null;
    readonly sender?: AgentInputSender | null;
  }[];
}
/** Exact mapping from one durable send request/input to the Task that admitted it. */
export interface AgentTaskAssociationReference {
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId | null;
  readonly sessionId: SessionId;
  readonly taskId: TaskId;
}
export interface AgentInputTaskSnapshot {
  readonly requestId: string;
  readonly originalGeneration: ProcessGeneration;
  readonly target: AgentSessionReference;
  readonly deliveryTarget?: AgentSessionReference;
  readonly transfer?: {
    /** Absent routing evidence is expressed by omitting the fields, never by a status value. */
    readonly status: 'current' | 'transferred';
    readonly requestId: string | null;
  };
  readonly inputId: string | null;
  readonly requestStatus: 'pending' | 'confirmed' | 'failed';
  /** Null when an older persisted receipt did not retain provenance. */
  readonly source?: AgentMessageSource | null;
  readonly sender?: AgentInputSender | null;
  readonly state:
    | 'request_pending'
    | 'waiting'
    | 'associated'
    | 'delivered_unassociated'
    | 'cancelled'
    | 'not_applied'
    | 'unknown';
  readonly task: AgentTaskAssociationReference | null;
}
export type AgentInputTaskLookup =
  | {
      readonly target: AgentSessionReference;
      readonly requestId: string;
      readonly originalGeneration: ProcessGeneration;
      readonly inputId?: string;
    }
  | {
      readonly target: AgentSessionReference;
      readonly inputId: string;
      readonly requestId?: never;
      readonly originalGeneration?: never;
    };
export interface AgentOwnerRequestSnapshot extends AgentTaskReference {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly status: 'pending' | 'answered' | 'cancelled' | 'expired';
  readonly answer: string | null;
  readonly revision: AgentServiceRevision;
  readonly checkpointReady: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface AgentReportSnapshot {
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId | null;
  readonly sessionId: SessionId | null;
  readonly reportId: string;
  readonly taskId: TaskId | null;
  readonly status: AgentTaskStatus;
  readonly summary: string | null;
  readonly result: string | null;
  readonly failure: AgentServiceFailure | null;
  readonly revision: AgentServiceRevision;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface AgentTranscriptSnapshot extends AgentSessionReference {
  readonly revision: AgentServiceRevision;
  readonly start: number;
  readonly total: number;
  readonly messages: readonly AgentMessage[];
  readonly nextBefore: number | null;
  readonly complete: boolean;
}
/** Bare image media type with an RFC 6838 restricted subtype, not a data URL or body. */
export function isImageReferenceMimeType(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 133 &&
    /^image\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i.test(value)
  );
}
/** One image attachment projected from history; pixels never cross the service boundary. */
export interface AgentSessionImageReference {
  readonly imageRef: string;
  readonly mimeType: string;
  /** One-based attachment position in its user message. */
  readonly position: number;
  readonly label?: string;
  /** Owner turns before the latest user message; absent for the current message. */
  readonly turnsAgo?: number;
}
export interface AgentSessionImageReferences {
  readonly current: readonly AgentSessionImageReference[];
  readonly earlier: readonly AgentSessionImageReference[];
}
/** Request budget for one prepared/persisted context; estimates are never provider usage. */
export interface AgentContextBudgetSnapshot {
  readonly contextWindow: number | null;
  readonly outputTokens: number;
  readonly availableInputTokens: number | null;
  readonly pressureTokens: number;
  readonly admitted: boolean;
  readonly estimatedTokens: number;
  readonly basis: 'estimate' | 'usage-anchor' | 'request-tokenizer';
  /** Effective automatic compaction trigger, when reported by this preparation. */
  readonly compactionTriggerTokens?: number | null;
}
export interface AgentContextProjectionSnapshot {
  readonly compacted: boolean;
  readonly boundaryMessageIndex: number;
  readonly summarizedMessages: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly lastCompaction: CompactionMarker | null;
}
export interface AgentContextSourceSnapshot {
  readonly providerId: string;
  readonly source: ContextSource;
  readonly adapterVersion?: number;
  readonly revision: string;
  readonly contributionIds: readonly string[];
}
export interface AgentContextTotalsSnapshot {
  readonly files: number;
  readonly included: number;
  readonly skipped: number;
  readonly truncated: number;
  readonly bytes: number;
  readonly estimatedTokens: number;
}
/** Read-only view of one exact Task/Execution context. File bodies are opt-in. */
export interface AgentContextInspectionSnapshot extends AgentSessionReference {
  readonly taskId: TaskId | null;
  readonly executionId: ExecutionId | null;
  readonly state: 'prepared' | 'persisted' | 'pinned' | 'preview' | 'none';
  readonly preparedAt: number | null;
  readonly preparedTaskId: TaskId | null;
  readonly preparedExecutionId: ExecutionId | null;
  readonly note: string | null;
  readonly model: ModelIdentity;
  readonly policy: { readonly id: string; readonly version: string | number } | null;
  readonly budget: AgentContextBudgetSnapshot | null;
  readonly hashes: {
    readonly model: string | null;
    readonly sources: string | null;
    readonly system: string | null;
    readonly tools: string | null;
    readonly transcript: string | null;
    readonly context: string | null;
    readonly contextSources: string | null;
  };
  readonly manifest: readonly ContextManifestEntry[];
  readonly sources: readonly AgentContextSourceSnapshot[];
  readonly contextSources: ContextSourcesSnapshot | null;
  readonly totals: AgentContextTotalsSnapshot;
  readonly baseInstruction: {
    readonly sourceId: string;
    readonly rootId: string;
    readonly relativePath: string;
    readonly contentHash: string;
  } | null;
  readonly projection: AgentContextProjectionSnapshot | null;
}
export interface AgentEffectSnapshot {
  readonly taskId: TaskId;
  readonly executionId: ExecutionId | null;
  readonly invocationId: string;
  readonly effect: ResultEffect;
  readonly status: 'pending' | 'unknown';
}
export interface AgentInvocationReceiptSnapshot {
  readonly kind: 'effect' | 'pre_dispatch';
  readonly id: string;
  readonly invocationId: string;
  readonly toolName: string;
  readonly schemaId: string;
  readonly resultVersion: number;
  readonly status: 'returned' | 'failed' | 'partial' | 'unknown' | 'pending';
  readonly effect: ResultEffect;
  readonly valid: boolean;
  readonly dataDigest?: string;
  readonly dispatch: 'not_dispatched' | 'dispatched';
  readonly reasonCode?: string;
  readonly authority?: 'miao.agent.pre-dispatch/1';
}
/** Safe, replay-free projection of one durable tool invocation. Arguments and result bodies are excluded. */
export interface AgentInvocationSnapshot {
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId | null;
  readonly sessionId: SessionId;
  readonly taskId: TaskId;
  readonly executionId: ExecutionId;
  readonly invocationId: string;
  readonly processGeneration: ProcessGeneration | null;
  readonly toolName: string;
  readonly effectClass: 'read' | 'write' | 'unknown';
  readonly pluginId: string | null;
  readonly pluginVersion: string | null;
  readonly implementationHash: string | null;
  readonly manifestHash: string | null;
  readonly actionRef: string | null;
  readonly toolSchemaVersion: string | null;
  readonly inputSchemaFingerprint: string | null;
  readonly resultSchemaId: string | null;
  readonly resultVersion: number | null;
  readonly state: 'pending' | 'returned' | 'failed' | 'unknown' | 'not_applied';
  readonly effect: ResultEffect;
  readonly resultStatus: 'returned' | 'failed' | 'partial' | 'unknown' | 'pending' | null;
  readonly receipt: AgentInvocationReceiptSnapshot | null;
  readonly lateResponse: boolean;
  readonly startedAt: number;
  readonly settledAt: number | null;
}
export interface AgentServiceStatusSnapshot {
  readonly generation: ProcessGeneration;
  readonly state: 'starting' | 'ready' | 'closing' | 'closed' | 'failed';
  readonly revision: AgentServiceRevision;
  readonly recoveryCompleted: boolean;
  readonly admissionOpen: boolean;
}
export interface AgentServiceReadySnapshot extends AgentServiceStatusSnapshot {
  readonly state: 'ready';
  readonly recoveryCompleted: true;
  readonly admissionOpen: true;
}
export interface AgentDurableReceipt {
  readonly requestId: string;
  readonly generation: ProcessGeneration;
  readonly durable: true;
}
export interface AgentStopReceipt extends AgentDurableReceipt {
  readonly target: AgentTaskReference;
  readonly revision: AgentServiceRevision;
  /** Exact Task status when the receipt was produced. */
  readonly taskStatus: AgentTaskStatus;
  readonly admissionClosed: boolean;
  /** Executions of the Task and its descendants that are still running or waiting. */
  readonly activeExecutions: number;
  readonly drained: boolean;
  /** Resource operations the Host adapter still holds after drain and release. */
  readonly pendingResourceOperations: number | null;
  /** Unconfirmed effects, or null when resource and journal facts cannot be counted exactly. */
  readonly unsettled: number | null;
  readonly unresolvedEffects: readonly AgentEffectSnapshot[];
}
export interface AgentUnloadReceipt extends AgentDurableReceipt {
  readonly child: AgentChildSnapshot;
  readonly unloaded: true;
  readonly historyRetained: true;
}
export interface AgentInputReceipt extends AgentDurableReceipt {
  readonly target: AgentSessionReference;
  readonly inputId: string;
  readonly applied: 'prompt' | 'queue' | 'steer' | 'interrupt';
  readonly source?: AgentMessageSource;
  readonly sender?: AgentInputSender | null;
}
export interface AgentInputTransferReceipt extends AgentDurableReceipt {
  readonly source: AgentSessionReference;
  readonly target: AgentSessionReference;
  readonly sourceRevision: AgentServiceRevision;
  readonly targetRevision: AgentServiceRevision;
  readonly status: 'transferred';
  readonly stoppedTaskId: TaskId | null;
  readonly unresolvedEffects: readonly AgentEffectSnapshot[];
  readonly migrationId: string;
  readonly inputs: readonly {
    readonly inputId: string;
    readonly originalRequestId: string | null;
    readonly sourceTaskId: TaskId | null;
    readonly message: AgentQueuedInput;
    readonly deliveryState: 'pending' | 'unknown';
    /** The Host explicitly authorized release of this legacy Session binding. */
    readonly releasedSessionBinding?: true;
  }[];
}
/** Cancellation affects only one waiting input. A batch or admitted input is never stopped here. */
export type AgentInputCancelOutcome =
  | 'cancelled'
  | 'already_cancelled'
  | 'delivered'
  | 'admitted'
  | 'batched'
  | 'pending_steer'
  | 'unknown'
  | 'not_found';
export interface AgentInputCancelReceipt extends AgentDurableReceipt {
  readonly target: AgentSessionReference;
  readonly inputId: string;
  readonly expectedRevision: AgentServiceRevision;
  readonly outcome: AgentInputCancelOutcome;
  readonly revision: AgentServiceRevision;
  readonly taskId: TaskId | null;
  /** Null means a legacy record lacks enough evidence to identify batch membership. */
  readonly batchInputIds: readonly string[] | null;
}
export interface AgentContextCompactionReceipt extends AgentDurableReceipt {
  readonly target: AgentSessionReference;
  readonly compaction: CompactionMarker | null;
}
export interface AgentServiceCloseReceipt extends AgentDurableReceipt {
  readonly closed: true;
  readonly admissionClosed: true;
  readonly drained: true;
  /** Drain means no live dispatch remains. Uncertain historical effects still retain their meaning. */
  readonly unresolvedEffects: readonly AgentEffectSnapshot[];
}
export interface AgentServicePage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}
export interface AgentServiceCommandMap {
  'service.start': { input: Record<string, never>; output: AgentServiceStatusSnapshot };
  'service.close': {
    input: { mode: 'drain' | 'cancel'; reason: string };
    output: AgentServiceCloseReceipt;
  };
  'identity.create': {
    input: { workspaceId: WorkspaceId; parentAgentId: AgentId | null; name: string };
    output: AgentDurableReceipt & { identity: AgentIdentitySnapshot };
  };
  'identity.set-status': {
    input: {
      workspaceId: WorkspaceId;
      agentId: AgentId;
      expectedRevision: AgentServiceRevision;
      status: 'active' | 'paused';
    };
    output: AgentDurableReceipt & { identity: AgentIdentitySnapshot };
  };
  'identity.rename': {
    input: {
      workspaceId: WorkspaceId;
      agentId: AgentId;
      expectedRevision: AgentServiceRevision;
      name: string;
    };
    output: AgentDurableReceipt & { identity: AgentIdentitySnapshot };
  };
  'identity.bind': {
    input: {
      workspaceId: WorkspaceId;
      agentId: AgentId;
      expectedRevision: AgentServiceRevision;
      bindingId: string;
    };
    output: AgentDurableReceipt &
      (
        | { outcome: 'bound'; identity: AgentIdentitySnapshot }
        | {
            outcome: 'not_applied';
            reason: 'busy' | 'unresolved_effect';
            identity: AgentIdentitySnapshot;
          }
      );
  };
  'session.create': {
    input: {
      workspaceId: WorkspaceId;
      agentId: AgentId;
      title?: string;
      model?: AgentModelSelection;
    };
    output: AgentDurableReceipt & { session: AgentSessionSnapshot };
  };
  'session.model.select': {
    input: {
      target: AgentSessionReference;
      expectedRevision: AgentServiceRevision;
      model: AgentModelSelection;
    };
    output: AgentDurableReceipt & { session: AgentSessionSnapshot };
  };
  'input.send': {
    input: {
      target: AgentSessionReference;
      text: string;
      images?: readonly AgentImage[];
      mode: 'queue' | 'steer' | 'interrupt';
      /** The Host must authorize this correlation before admission and again on delivery. */
      continuation?: { taskId: TaskId; correlationId: string };
      /** Reject a redirected or transferred Session rather than selecting another recipient. */
      requireExactSession?: boolean;
      /** Require this exact target at admission, without forbidding a later Host migration. */
      requireExactTarget?: boolean;
    };
    output: AgentInputReceipt;
  };
  'input.transfer': {
    input: {
      source: AgentSessionReference;
      target: AgentSessionReference;
      expectedSourceRevision: AgentServiceRevision;
      expectedTargetRevision: AgentServiceRevision;
      stopActive: boolean;
      migrationId: string;
      /** Host-approved exact legacy owner queue entries, matched against their durable receipts. */
      releaseSessionBindings?: readonly { inputId: string; requestId: string }[];
    };
    output: AgentInputTransferReceipt;
  };
  'input.promote': {
    input: {
      target: AgentSessionReference;
      inputId: string;
      expectedRevision: AgentServiceRevision;
    };
    output: AgentDurableReceipt & { input: AgentInputSnapshot };
  };
  'input.defer': AgentServiceCommandMap['input.promote'];
  'input.cancel': {
    input: {
      target: AgentSessionReference;
      inputId: string;
      expectedRevision: AgentServiceRevision;
    };
    output: AgentInputCancelReceipt;
  };
  'context.compact': {
    input: { target: AgentSessionReference; instructions?: string };
    output: AgentContextCompactionReceipt;
  };
  'input.pause': {
    input: {
      target: AgentSessionReference;
      expectedRevision: AgentServiceRevision;
      migrationId?: string;
    };
    output: AgentDurableReceipt & { input: AgentInputSnapshot };
  };
  'input.resume': {
    input: {
      target: AgentSessionReference;
      expectedRevision: AgentServiceRevision;
      migrationId?: string;
    };
    output: AgentDurableReceipt & { input: AgentInputSnapshot };
  };
  'child.create': {
    input: {
      parent: AgentSessionReference & { agentId: AgentId };
      parentTaskId: TaskId | null;
      expectedParentRevision: AgentServiceRevision | null;
      task: string;
      name?: string;
    };
    output: AgentDurableReceipt & {
      child: AgentChildSnapshot;
      task: AgentTaskSnapshot;
      created: boolean;
    };
  };
  'child.send': {
    input: { target: AgentChildReference; text: string; mode: 'queue' | 'steer' };
    output: AgentInputReceipt;
  };
  'child.reply': {
    input: { source: AgentChildReference; text: string; expectReply: boolean };
    output: AgentInputReceipt;
  };
  'child.stop': {
    input: {
      target: AgentChildTarget;
      taskId: TaskId;
      executionId: ExecutionId | null;
      expectedTaskRevision: AgentServiceRevision;
      reason: string;
    };
    output: AgentStopReceipt;
  };
  'child.unload': {
    input: {
      target: AgentChildTarget;
      reason: string;
      precondition?: {
        taskId: TaskId;
        taskRevision: AgentServiceRevision;
        inputRevision: AgentServiceRevision;
      };
    };
    output: AgentUnloadReceipt;
  };
  'task.stop': { input: { target: AgentTaskTarget; reason: string }; output: AgentStopReceipt };
  'task.resume': {
    input: { target: AgentTaskTarget };
    output: AgentDurableReceipt & { task: AgentTaskSnapshot };
  };
  'owner.answer': {
    input: {
      target: AgentTaskReference;
      ownerRequestId: string;
      expectedRevision: AgentServiceRevision;
      answer: string;
    };
    output: AgentDurableReceipt & { request: AgentOwnerRequestSnapshot };
  };
}
export interface AgentServiceQueryMap {
  'service.status': { input: Record<string, never>; output: AgentServiceStatusSnapshot };
  /** Completes only after startup recovery has opened admission, or returns a structured error. */
  'service.ready': { input: Record<string, never>; output: AgentServiceReadySnapshot };
  /** Null searches the current generation only. Historical outcomes require their exact original generation. */
  'request.get': {
    input: { requestId: string; originalGeneration: ProcessGeneration | null };
    output: AgentRequestSnapshot | null;
  };
  'identity.get': {
    input: { workspaceId: WorkspaceId; agentId: AgentId };
    output: AgentIdentitySnapshot | null;
  };
  'identity.list': {
    input: { workspaceId: WorkspaceId; cursor?: string; limit?: number };
    output: AgentServicePage<AgentIdentitySnapshot>;
  };
  'session.get': { input: { target: AgentSessionReference }; output: AgentSessionSnapshot | null };
  'session.list': {
    input: { workspaceId: WorkspaceId; agentId?: AgentId; cursor?: string; limit?: number };
    output: AgentServicePage<AgentSessionSnapshot>;
  };
  'session.transcript': {
    input: {
      target: AgentSessionReference;
      /** Inclusive raw transcript offset, for refreshing an append-only suffix. */
      /** Display clients can omit raw tool output while retaining call IDs and receipt details. */
      includeToolResultContent?: boolean;
      from?: number;
      before?: number;
      limit?: number;
      expectedRevision?: AgentServiceRevision;
    };
    output: AgentTranscriptSnapshot;
  };
  'session.image-references': {
    input: {
      target: AgentSessionReference;
      /** Most recent transcript messages to project; defaults to the historical 60-message window. */
      limit?: number;
    };
    output: AgentSessionImageReferences;
  };
  'session.results': {
    input: { target: AgentSessionReference };
    output: AgentSessionReference & {
      results: readonly {
        afterTranscriptIndex: number;
        createdAt: number;
        result: InlineResultRef;
        summary: string;
      }[];
    };
  };
  'result.document': {
    input: { target: AgentSessionReference; id: string; revision: 1 };
    output: InlineResultDocument | InlineHtmlDocument | null;
  };
  'result.source': {
    input: { target: AgentSessionReference; id: string; revision: 1; sourceId: string };
    output: {
      id: string;
      name: string;
      mediaType: 'application/json' | 'text/plain' | 'text/csv';
      sha256: string;
      bytes: number;
      origin?: 'host' | 'model';
      content: string;
    } | null;
  };
  /** Read-only pinned/last prepared context. Preview and file text are Host-only. */
  'context.inspect': {
    input: {
      target: AgentSessionReference;
      taskId?: TaskId;
      executionId?: ExecutionId;
      preview?: boolean;
      includeText?: boolean;
    };
    output: AgentContextInspectionSnapshot | null;
  };
  'input.get': { input: { target: AgentSessionReference }; output: AgentInputSnapshot };
  /** Queries the exact original send generation; never associates by arrival time or latest Task. */
  'input.task.get': { input: AgentInputTaskLookup; output: AgentInputTaskSnapshot | null };
  /** Discover current sources without changing Task pins; future independent Tasks discover again. */
  'skills.refresh': {
    input: { target: AgentSessionReference };
    output: AgentSkillCataloguePreview;
  };
  'child.get': {
    input: { parent: AgentSessionReference & { agentId: AgentId }; childId: string };
    output: AgentChildSnapshot | null;
  };
  'child.list': {
    input: { parent: AgentSessionReference & { agentId: AgentId }; includeUnloaded?: boolean };
    output: readonly AgentChildSnapshot[];
  };
  /** Resolve the durable direct-parent relation for this exact child Session. */
  'child.resolve': { input: { target: AgentSessionReference }; output: AgentChildSnapshot | null };
  'task.get': {
    input: { workspaceId: WorkspaceId; taskId: TaskId };
    output: AgentTaskSnapshot | null;
  };
  'task.list': {
    input: { target: AgentSessionReference; cursor?: string; limit?: number };
    output: AgentServicePage<AgentTaskSnapshot>;
  };
  'execution.list': {
    input: { target: AgentTaskReference };
    output: readonly AgentExecutionSnapshot[];
  };
  /** Lists persisted invocation receipts for one exact Execution; this query never replays calls. */
  'execution.invocations': {
    input: {
      target: AgentTaskReference & { executionId: ExecutionId };
      cursor?: string;
      limit?: number;
    };
    output: AgentServicePage<AgentInvocationSnapshot>;
  };
  'owner.list': {
    input: { target: AgentSessionReference };
    output: readonly AgentOwnerRequestSnapshot[];
  };
  'report.get': {
    input: { workspaceId: WorkspaceId; reportId: string };
    output: AgentReportSnapshot | null;
  };
}
export type AgentServiceCommandName = keyof AgentServiceCommandMap;
export type AgentServiceQueryName = keyof AgentServiceQueryMap;
export interface AgentServiceRequestBase {
  readonly protocol: typeof AGENT_SERVICE_PROTOCOL;
  readonly requestId: string;
}
export type AgentServiceCommandRequest<
  N extends AgentServiceCommandName = AgentServiceCommandName,
> = {
  [K in N]: AgentServiceRequestBase & {
    readonly kind: 'command';
    readonly name: K;
    readonly generation: K extends 'service.start' ? null : ProcessGeneration;
    readonly payload: AgentServiceCommandMap[K]['input'];
  };
}[N];
export type AgentServiceQueryRequest<N extends AgentServiceQueryName = AgentServiceQueryName> = {
  [K in N]: AgentServiceRequestBase & {
    readonly kind: 'query';
    readonly name: K;
    readonly generation: ProcessGeneration;
    readonly payload: AgentServiceQueryMap[K]['input'];
  };
}[N];
export type AgentServiceRequest = AgentServiceCommandRequest | AgentServiceQueryRequest;
export interface AgentServiceErrorSnapshot {
  readonly code: string;
  readonly message: string;
  readonly retry: 'never' | 'same-request' | 'after-query';
  /** Only the actual authority may issue a no-effect proof. */
  readonly effect?: ResultEffect;
}
export type AgentServiceResult<R extends AgentServiceRequest> = R extends {
  kind: 'command';
  name: infer C;
}
  ? C extends AgentServiceCommandName
    ? AgentServiceCommandMap[C]['output']
    : never
  : R extends { kind: 'query'; name: infer Q }
    ? Q extends AgentServiceQueryName
      ? AgentServiceQueryMap[Q]['output']
      : never
    : never;
export type AgentServiceResponse<R extends AgentServiceRequest = AgentServiceRequest> = {
  readonly protocol: typeof AGENT_SERVICE_PROTOCOL;
  readonly kind: 'response';
  readonly operation: R['kind'];
  readonly name: R['name'];
  readonly requestId: string;
  readonly generation: ProcessGeneration;
} & (
  | { readonly ok: true; readonly result: AgentServiceResult<R> }
  | { readonly ok: false; readonly error: AgentServiceErrorSnapshot }
);
/** A request outcome is queried from durable authority; events cannot settle an uncertain request. */
export interface AgentRequestSnapshot {
  readonly requestId: string;
  readonly generation: ProcessGeneration;
  readonly name: AgentServiceCommandName;
  readonly status: 'pending' | 'confirmed' | 'failed';
  readonly revision: AgentServiceRevision;
  readonly response: AgentServiceResponse<AgentServiceCommandRequest> | null;
}
export interface AgentServiceEventMap {
  'service.changed': AgentServiceStatusSnapshot;
  'identity.changed': AgentIdentitySnapshot;
  'session.changed': AgentSessionSnapshot;
  'input.changed': AgentInputSnapshot;
  'input.delivered': AgentInputReceipt;
  'child.changed': AgentChildSnapshot;
  'task.changed': AgentTaskSnapshot;
  'execution.changed': AgentExecutionSnapshot;
  'owner.changed': AgentOwnerRequestSnapshot;
  'report.available': AgentReportSnapshot;
  /** Live projection only. Task and transcript snapshots remain authoritative. */
  'activity.event': AgentSessionReference & {
    readonly event: Extract<
      MiaoAgentEvent,
      {
        type:
          | 'agent-started'
          | 'agent-failed'
          | 'text-delta'
          | 'thinking-delta'
          | 'message-completed'
          | 'tool-started'
          | 'tool-progress'
          | 'tool-completed'
          | 'tool-failed'
          | 'tool-batch-completed'
          | 'context-compacting'
          | 'context-compacted'
          | 'inline-result-published';
      }
    >;
  };
}
export type AgentServiceEvent = {
  [K in keyof AgentServiceEventMap]: {
    readonly protocol: typeof AGENT_SERVICE_PROTOCOL;
    readonly kind: 'event';
    readonly name: K;
    readonly generation: ProcessGeneration;
    readonly sequence: number;
    readonly previousSequence?: number;
    readonly payload: AgentServiceEventMap[K];
  };
}[keyof AgentServiceEventMap];
export interface AgentServiceSubscription {
  readonly generation: ProcessGeneration;
  readonly afterSequence?: number;
  readonly workspaceId?: WorkspaceId;
  readonly agentId?: AgentId;
  readonly sessionId?: SessionId;
}
/** Transport cancellation stops waiting only; persisted cancellation is task.stop or child.stop. */
export interface AgentServiceTransport {
  request(request: AgentServiceRequest, options?: { signal?: AbortSignal }): Promise<unknown>;
  subscribe?(
    input: AgentServiceSubscription,
    listener: (event: unknown) => void,
    onError?: (error: unknown) => void,
  ): () => void;
}
/** A process boundary has one handler over the existing state authority, never another task state machine. */
export interface AgentServiceEndpoint {
  handle(request: AgentServiceRequest): Promise<AgentServiceResponse>;
  subscribe(
    input: AgentServiceSubscription,
    listener: (event: AgentServiceEvent) => void,
  ): () => void;
}
