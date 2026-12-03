import type {
  HarnessBinding,
  HarnessDelivery,
  HarnessFailure,
  HarnessOwnerRequest,
  HarnessRecord,
  HarnessTask,
  MiaoAgentEvent,
} from '../foundation/contracts/index';
import type { ToolCallAudit } from '../contracts/capabilities';
import type { HarnessStore } from './store';

export interface PrepareHarnessTask {
  id?: string;
  title: string;
  origin: HarnessTask['origin'];
  parentTaskId?: string | null;
  requestedByAgentId?: string | null;
  legacyRunId?: string | null;
  checkpoint?: Record<string, unknown>;
}

export interface EnqueueHarnessDeliveryInput {
  /** Host-verified binding for the receiving Agent Session. */
  binding: HarnessBinding;
  reportId: string;
  taskId?: string;
  text: string;
  recipientAgentId: string;
}

export interface PendingHarnessDeliveryFilter {
  workspaceId?: string;
}

export type HarnessDeliveryIdFactory = (reportId: string, recipientAgentId: string) => string;

/**
 * Host-owned Task/Execution authority surface.
 *
 * Defined as a standalone contract independent of the reference coordinator implementation.
 * The framework must never create product state when the host has not explicitly selected an authority.
 */
export interface HarnessRuntimeAuthority {
  readonly store: HarnessStore;
  readonly durable: boolean;
  setPendingInputProbe(probe: ((sessionId: string) => boolean) | null): void;
  onTaskSettled(listener: (task: HarnessTask) => void): () => void;
  notifySettled(task: HarnessTask): void;
  forgetSessions(sessionIds: readonly string[]): void;
  setExternalExecutionOwnership(enabled: boolean): void;
  startExternalTask(taskId: string, executionId: string): void;
  settleExternalTask(
    taskId: string,
    executionId: string,
    status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted',
    failure?: { code: string; message: string },
  ): void;
  attachExecution(taskId: string, executionId: string, status: HarnessTask['status']): HarnessTask;
  resumeInterruptedExecution(
    taskId: string,
    executionId: string,
    expectedRevision: number,
  ): HarnessTask;
  linkReport(taskId: string, runId: string): HarnessTask;
  putJournal(record: Extract<HarnessRecord, { kind: 'journal' }>): void;
  putOwnerRequest(record: HarnessOwnerRequest, expectedRevision: number | null): void;
  reparentTask(taskId: string): HarnessTask;
  transaction<T>(work: () => T): T;
  hasPurge(): boolean;
  purge(input: { sessionIds: readonly string[]; taskIds: readonly string[] }): void;
  prepare(binding: HarnessBinding, input: PrepareHarnessTask): HarnessTask;
  beforePrompt(binding: HarnessBinding, text: string): HarnessTask;
  currentTask(sessionId: string): HarnessTask | null;
  context(
    sessionId: string,
  ): { binding: HarnessBinding; taskId: string; executionId: string } | null;
  checkpoint(taskId: string, patch: Record<string, unknown>): void;
  resumeTask(taskId: string): HarnessTask;
  resumeTaskForOwnerAnswer(taskId: string): HarnessTask;
  observe(event: MiaoAgentEvent): MiaoAgentEvent;
  finishTask(
    taskId: string,
    status: 'succeeded' | 'failed' | 'cancelled',
    result?: string,
    failure?: HarnessFailure,
  ): HarnessTask | null;
  cancelTask(taskId: string): void;
  ownerChanged(request: HarnessOwnerRequest): void;
  shouldYieldForChildren(sessionId: string): boolean;
  beforeTool(audit: ToolCallAudit): { block?: boolean; reason?: string } | undefined;
  rejectTool(audit: ToolCallAudit, reasonCode: string): void;
  afterTool(audit: ToolCallAudit): void;
  unresolvedEffects(taskId: string): Array<{
    taskId: string;
    executionId: string | null;
    invocationId: string;
    effect: 'unknown' | 'queued' | 'partial';
    status: 'pending' | 'unknown';
  }>;
  recover(): number;
  journal(
    binding: HarnessBinding,
    type: string,
    data: Record<string, unknown>,
    taskId?: string | null,
    executionId?: string | null,
  ): void;
  describe(sessionId: string): string;
}

/** Host-owned delivery outbox surface; the reference delivery implementation is opt-in. */
export interface HarnessDeliveryAuthority {
  enqueue(input: EnqueueHarnessDeliveryInput): HarnessDelivery;
  claim(id: string): HarnessDelivery | null;
  delivered(id: string): void;
  failed(id: string, error: unknown): void;
  pending(filter?: PendingHarnessDeliveryFilter): HarnessDelivery[];
  recover(): number;
}
