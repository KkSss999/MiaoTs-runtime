import { toolResultStatus } from './result-status';
export { toolResultStatus } from './result-status';
import { createHash, randomUUID } from 'node:crypto';
import {
  safeAgentError,
  resolveToolContract,
  toolAuditEffect,
  toolUnavailableReason,
  HarnessBinding,
  HarnessTask,
  HarnessExecution,
  HarnessFailure,
  HarnessOwnerRequest,
  HarnessRecord,
  MiaoAgentEvent,
} from '../foundation/contracts/index';
import { allHarnessRecords, type HarnessStore } from './store';
import type { ToolCallAudit, PluginToolInvocationMetadata } from '../contracts/capabilities';
import type { HarnessRuntimeAuthority, PrepareHarnessTask } from './authority';
export type { PrepareHarnessTask } from './authority';
import { pluginInvocationMetadata } from './invocation-projection';
import { contextHash } from '../context/fingerprint';

const terminal = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);

/** Owns business task identity independently of the model loop run identity. */
export class HarnessCoordinator implements HarnessRuntimeAuthority {
  private readonly active = new Map<string, string>();
  private readonly executions = new Map<string, string>();
  /** Main-owned executions are not rows in this store, so the live run is tracked here. */
  private readonly liveRuns = new Map<string, string>();
  private readonly activationCounters = new Map<string, number>();
  private readonly lastContext = new Map<string, { taskId: string; executionId: string }>();
  private readonly invocationStarts = new Map<
    string,
    {
      at: number;
      context: { binding: HarnessBinding; taskId: string; executionId: string };
      plugin?: PluginToolInvocationMetadata;
      processGeneration?: string | number;
      inputSchemaFingerprint?: string;
    }
  >();
  private error: Error | null = null;
  private externalExecutions = false;
  constructor(
    readonly store: HarnessStore,
    private readonly now: () => number = Date.now,
    private readonly isReadOnlyPluginCall?: (audit: ToolCallAudit) => boolean,
  ) {}

  private isReadOnly(audit: ToolCallAudit): boolean {
    if (!audit.plugin) return toolAuditEffect(audit.toolName, audit.args) === 'read';
    if (audit.plugin.effectClass === 'read') return true;
    try {
      return this.isReadOnlyPluginCall?.(audit) === true;
    } catch {
      return false;
    }
  }

  private pendingInput: ((sessionId: string) => boolean) | null = null;
  private readonly settledListeners = new Set<(task: HarnessTask) => void>();
  /** True while a session still has messages queued for it. A task must not close under them. */
  setPendingInputProbe(probe: ((sessionId: string) => boolean) | null): void {
    this.pendingInput = probe;
  }
  /** Called once a task reaches a state its parent has to hear about (terminal or interrupted). */
  onTaskSettled(listener: (task: HarnessTask) => void): () => void {
    this.settledListeners.add(listener);
    return () => {
      this.settledListeners.delete(listener);
    };
  }
  notifySettled(task: HarnessTask): void {
    for (const listener of this.settledListeners) {
      try {
        listener(task);
      } catch {
        /* a listener never changes the task */
      }
    }
  }

  /** Drop everything remembered in memory about Sessions whose records were erased. */
  forgetSessions(sessionIds: readonly string[]): void {
    for (const id of sessionIds) {
      this.active.delete(id);
      this.executions.delete(id);
      this.liveRuns.delete(id);
      this.activationCounters.delete(id);
      this.lastContext.delete(id);
      this.invocationStarts.delete(id);
    }
  }

  /** Main Harness owns attempt rows when true; this coordinator keeps task/UI projection only. */
  setExternalExecutionOwnership(enabled: boolean): void {
    this.externalExecutions = enabled;
  }

  /** Bind Main's attempt to the existing conversation Task, without creating another Task. */
  startExternalTask(taskId: string, executionId: string): void {
    const task = this.store.get('task', taskId);
    if (!task || terminal.has(task.status)) throw new Error('EXTERNAL_TASK_UNAVAILABLE');
    this.checkpoint(taskId, { neutralExecutionId: executionId, activeExecutionId: executionId });
    const current = this.store.get('task', taskId)!;
    this.store.put(
      { ...current, status: 'running', revision: current.revision + 1, updatedAt: this.now() },
      current.revision,
    );
  }

  /** Attach a Host-owned attempt to an existing Task without creating another Task. */
  attachExecution(taskId: string, executionId: string, status: HarnessTask['status']): HarnessTask {
    const task = this.store.get('task', taskId);
    if (
      !task ||
      !executionId ||
      !['running', 'queued', 'waiting_owner', 'waiting_children'].includes(status)
    )
      throw new Error('EXTERNAL_TASK_UNAVAILABLE');
    if (terminal.has(task.status)) throw new Error('EXTERNAL_TASK_UNAVAILABLE');
    const active = task.checkpoint.neutralExecutionId;
    if (active && active !== executionId && task.checkpoint.settledExternalExecutionId !== active)
      throw new Error('EXTERNAL_EXECUTION_UNSETTLED');
    if (active === executionId && task.status === status) return task;
    const next: HarnessTask = {
      ...task,
      status,
      checkpoint: {
        ...task.checkpoint,
        activeExecutionId: executionId,
        neutralExecutionId: executionId,
      },
      revision: task.revision + 1,
      updatedAt: this.now(),
    };
    this.store.put(next, task.revision);
    return next;
  }

  /** Host recovery resumes an interrupted attempt only after its effects were reconciled. */
  resumeInterruptedExecution(
    taskId: string,
    executionId: string,
    expectedRevision: number,
  ): HarnessTask {
    const task = this.store.get('task', taskId);
    if (
      !task ||
      task.status !== 'interrupted' ||
      task.revision !== expectedRevision ||
      task.checkpoint.neutralExecutionId !== executionId
    )
      throw new Error('EXTERNAL_EXECUTION_STALE');
    const next: HarnessTask = {
      ...task,
      status: 'running',
      revision: task.revision + 1,
      updatedAt: this.now(),
    };
    this.store.put(next, task.revision);
    return next;
  }

  /** Host-owned report binding update. The Task revision still advances monotonically. */
  linkReport(taskId: string, runId: string): HarnessTask {
    const task = this.store.get('task', taskId);
    if (!task) throw new Error('Task is unavailable.');
    const next: HarnessTask = {
      ...task,
      legacyRunId: runId,
      revision: task.revision + 1,
      updatedAt: this.now(),
    };
    this.store.put(next, task.revision);
    return next;
  }

  /** Append a Host-derived execution fact without inventing a second effect ledger. */
  putJournal(record: Extract<HarnessRecord, { kind: 'journal' }>): void {
    this.store.put(record, null);
  }

  /** Persist an owner-request transition through the authority revision check. */
  putOwnerRequest(record: HarnessOwnerRequest, expectedRevision: number | null): void {
    this.store.put(record, expectedRevision);
  }

  /** Run an authority write set atomically without exposing the mutable store. */
  transaction<T>(work: () => T): T {
    return this.store.transaction(work);
  }

  /** Whether the backing store can erase a whole conversation tree. */
  hasPurge(): boolean {
    return typeof this.store.purge === 'function';
  }

  /** Erase authority records for deleted Sessions and Tasks. */
  purge(input: { sessionIds: readonly string[]; taskIds: readonly string[] }): void {
    if (!this.store.purge) throw new Error('HARNESS_PURGE_UNAVAILABLE');
    this.store.purge({ sessionIds: [...input.sessionIds], taskIds: [...input.taskIds] });
  }

  get durable(): boolean {
    return this.store.durable === true;
  }

  /** Detach a child Task whose owning Session was erased; the child keeps its own history. */
  reparentTask(taskId: string): HarnessTask {
    const task = this.store.get('task', taskId);
    if (!task) throw new Error('Task is unavailable.');
    const next: HarnessTask = {
      ...task,
      parentTaskId: null,
      revision: task.revision + 1,
      updatedAt: this.now(),
    };
    this.store.put(next, task.revision);
    return next;
  }

  settleExternalTask(
    taskId: string,
    executionId: string,
    status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted',
    failure?: { code: string; message: string },
  ): void {
    const task = this.store.get('task', taskId);
    if (!task || terminal.has(task.status) || task.checkpoint.neutralExecutionId !== executionId)
      return;
    const result =
      typeof task.checkpoint.lastAssistantText === 'string'
        ? task.checkpoint.lastAssistantText
        : '';
    const safeFailure = failure ? safeAgentError(failure.code) : undefined;
    if (status !== 'interrupted') {
      this.finishTask(taskId, status, result, safeFailure);
      return;
    }
    const next: HarnessTask = {
      ...task,
      status,
      result,
      ...(safeFailure ? { failure: safeFailure } : {}),
      revision: task.revision + 1,
      updatedAt: this.now(),
    };
    this.store.put(next, task.revision);
    this.notifySettled(next);
  }

  prepare(binding: HarnessBinding, input: PrepareHarnessTask): HarnessTask {
    const id = input.id ?? `task_${randomUUID()}`;
    const previous = this.store.get('task', id);
    if (previous) {
      if (
        previous.sessionId !== binding.sessionId ||
        previous.workspaceId !== binding.workspaceId ||
        previous.agentId !== binding.agentId ||
        previous.storeId !== binding.storeId
      )
        throw new Error('Task does not belong to this session.');
      this.active.set(binding.sessionId, id);
      return previous;
    }
    const at = this.now();
    const task: HarnessTask = {
      ...binding,
      kind: 'task',
      id,
      revision: 0,
      createdAt: at,
      updatedAt: at,
      origin: input.origin,
      title: input.title.slice(0, 20000),
      parentTaskId: input.parentTaskId ?? null,
      requestedByAgentId: input.requestedByAgentId ?? null,
      legacyRunId: input.legacyRunId ?? null,
      status: 'queued',
      checkpoint: {
        ...input.checkpoint,
        harnessActivation: this.nextActivation(binding.sessionId),
      },
      result: '',
    };
    this.store.transaction(() => {
      this.store.put(task, null);
      this.journal(binding, 'task.created', { origin: task.origin }, task.id);
    });
    this.active.set(binding.sessionId, id);
    return task;
  }

  beforePrompt(binding: HarnessBinding, text: string): HarnessTask {
    const existing = this.currentTask(binding.sessionId);
    if (
      existing &&
      (existing.workspaceId !== binding.workspaceId ||
        existing.agentId !== binding.agentId ||
        existing.storeId !== binding.storeId)
    )
      throw new Error('Task does not belong to this binding.');
    if (existing?.status === 'interrupted') return this.resumeTask(existing.id);
    if (existing && !terminal.has(existing.status)) return existing;
    return this.prepare(binding, { title: text, origin: 'owner' });
  }

  currentTask(sessionId: string): HarnessTask | null {
    const id = this.active.get(sessionId);
    if (id) return this.store.get('task', id);
    const tasks = allHarnessRecords(this.store, 'task', { sessionId });
    tasks.sort(
      (a, b) =>
        Number(b.checkpoint.harnessActivation ?? 0) - Number(a.checkpoint.harnessActivation ?? 0) ||
        b.createdAt - a.createdAt ||
        b.id.localeCompare(a.id),
    );
    const task = tasks[0];
    if (task) this.active.set(sessionId, task.id);
    return task ?? null;
  }
  private nextActivation(sessionId: string): number {
    const previous =
      this.activationCounters.get(sessionId) ??
      Math.max(
        0,
        ...allHarnessRecords(this.store, 'task', { sessionId }).map((task) =>
          Number(task.checkpoint.harnessActivation ?? 0),
        ),
      );
    const next = previous + 1;
    this.activationCounters.set(sessionId, next);
    return next;
  }
  context(
    sessionId: string,
  ): { binding: HarnessBinding; taskId: string; executionId: string } | null {
    const task = this.currentTask(sessionId);
    const executionId = this.executions.get(sessionId);
    return task && executionId ? { binding: task, taskId: task.id, executionId } : null;
  }

  checkpoint(taskId: string, patch: Record<string, unknown>): void {
    const task = this.store.get('task', taskId);
    if (!task) throw new Error('Task checkpoint has no task.');
    if ('adoptedSkills' in patch) {
      const previous = (task.checkpoint.adoptedSkills ?? {}) as Record<string, unknown>;
      const next = patch.adoptedSkills as Record<string, unknown> | undefined;
      for (const [id, value] of Object.entries(previous))
        if (!next || digest(value) !== digest(next[id]))
          throw new Error('SKILL_SNAPSHOT_IMMUTABLE');
    }
    if (
      task.checkpoint.harnessContent !== undefined &&
      'harnessContent' in patch &&
      digest(task.checkpoint.harnessContent) !== digest(patch.harnessContent)
    )
      throw new Error('HARNESS_SNAPSHOT_IMMUTABLE');
    this.store.put(
      {
        ...task,
        checkpoint: { ...task.checkpoint, ...patch },
        revision: task.revision + 1,
        updatedAt: this.now(),
      },
      task.revision,
    );
  }

  resumeTask(taskId: string): HarnessTask {
    return this.resume(taskId, false);
  }

  /** An owner answer may continue the conversation without authorizing unresolved writes. */
  resumeTaskForOwnerAnswer(taskId: string): HarnessTask {
    return this.resume(taskId, true);
  }

  private resume(taskId: string, _ownerAnswer: boolean): HarnessTask {
    const task = this.store.get('task', taskId);
    if (!task) throw new Error('Task is unavailable.');
    if (['succeeded', 'failed', 'cancelled'].includes(task.status))
      throw new Error('The task is already terminal.');
    const next: HarnessTask = {
      ...task,
      checkpoint: {
        ...task.checkpoint,
        harnessActivation: this.nextActivation(task.sessionId),
        ownerAnswerReadOnly: false,
        effectRecoveryPending: false,
      },
      status: 'queued',
      revision: task.revision + 1,
      updatedAt: this.now(),
    };
    this.store.put(next, task.revision);
    this.active.set(task.sessionId, taskId);
    return next;
  }

  /** Enrichment runs before UI subscribers, so all consumers share the same identities. */
  observe(event: MiaoAgentEvent): MiaoAgentEvent {
    if (event.type === 'owner-request' || event.type === 'harness-task') return event;
    if (!('sessionId' in event)) return event;
    const sessionId = event.sessionId;
    let task = this.currentTask(sessionId);
    if (this.externalExecutions) {
      if (event.type === 'agent-started' && task) {
        const executionId =
          typeof task.checkpoint.neutralExecutionId === 'string'
            ? task.checkpoint.neutralExecutionId
            : undefined;
        if (executionId) {
          this.executions.set(sessionId, executionId);
          this.liveRuns.set(sessionId, event.runId);
          this.lastContext.set(sessionId, { taskId: task.id, executionId });
        }
      } else if (event.type === 'message-completed' && event.role === 'assistant' && task) {
        this.checkpoint(task.id, { lastAssistantText: event.text.slice(0, 100000) });
      } else if (
        event.type === 'agent-idle' ||
        event.type === 'agent-failed' ||
        event.type === 'agent-aborted'
      ) {
        this.executions.delete(sessionId);
        this.liveRuns.delete(sessionId);
      }
      return this.enrich(event, this.lastContext.get(sessionId));
    }
    if (!task) return this.enrich(event, this.lastContext.get(sessionId));
    if (terminal.has(task.status)) {
      if (['agent-idle', 'agent-failed', 'agent-aborted'].includes(event.type)) {
        const id = this.executions.get(sessionId),
          execution = id ? this.store.get('execution', id) : null;
        if (
          execution &&
          execution.taskId === task.id &&
          (!('runId' in event) || !event.runId || execution.runtimeRunId === event.runId) &&
          !terminal.has(execution.status)
        )
          this.store.put(
            {
              ...execution,
              status:
                task.status === 'cancelled'
                  ? 'cancelled'
                  : event.type === 'agent-failed'
                    ? 'failed'
                    : 'succeeded',
              revision: execution.revision + 1,
              updatedAt: event.at,
            },
            execution.revision,
          );
        this.executions.delete(sessionId);
        this.liveRuns.delete(sessionId);
      }
      return this.enrich(event, this.lastContext.get(sessionId));
    }
    if (
      event.type !== 'agent-started' &&
      'runId' in event &&
      event.runId &&
      task.checkpoint.lastRuntimeRunId !== event.runId
    )
      return event;
    try {
      if (event.type === 'agent-started') {
        const priorRun = allHarnessRecords(this.store, 'execution', {
          workspaceId: task.workspaceId,
          sessionId,
        }).find((execution) => execution.runtimeRunId === event.runId);
        if (priorRun && priorRun.taskId !== task.id) return event;
        const id = `${task.id}:execution:${event.runId}`;
        const existing = this.store.get('execution', id);
        if (existing && terminal.has(existing.status)) {
          return this.enrich(
            { ...event, taskId: existing.taskId, executionId: existing.id },
            { taskId: existing.taskId, executionId: existing.id },
          );
        }
        this.store.transaction(() => {
          task = this.store.get('task', task!.id)!;
          const attempt = existing?.attempt ?? Number(task.checkpoint.attempts ?? 0) + 1;
          if (!existing) {
            const execution: HarnessExecution = {
              ...this.binding(task),
              kind: 'execution',
              id,
              taskId: task.id,
              runtimeRunId: event.runId,
              attempt,
              status: 'running',
              revision: 0,
              createdAt: event.at,
              updatedAt: event.at,
            };
            this.store.put(execution, null);
            this.journal(
              task,
              'execution.started',
              { runtimeRunId: event.runId, attempt },
              task.id,
              id,
            );
          }
          const priorCheckpoint = { ...task.checkpoint };
          if (!existing) delete priorCheckpoint.lastAssistantText;
          const checkpoint = {
            ...priorCheckpoint,
            attempts: Math.max(attempt, Number(task.checkpoint.attempts ?? 0)),
            lastExecutionId: id,
            lastRuntimeRunId: event.runId,
          };
          if (!existing || task.status !== 'running' || task.checkpoint.lastExecutionId !== id) {
            this.store.put(
              {
                ...task,
                status: 'running',
                checkpoint,
                revision: task.revision + 1,
                updatedAt: event.at,
              },
              task.revision,
            );
          }
        });
        this.executions.set(sessionId, id);
        this.lastContext.set(sessionId, { taskId: task.id, executionId: id });
      } else if (
        event.type === 'message-completed' &&
        event.role === 'assistant' &&
        event.stopReason !== 'toolUse'
      ) {
        this.checkpoint(task.id, { lastAssistantText: event.text.slice(0, 100000) });
      } else if (
        event.type === 'agent-idle' ||
        event.type === 'agent-aborted' ||
        event.type === 'agent-failed'
      ) {
        const id = this.executions.get(sessionId);
        const execution = id ? this.store.get('execution', id) : null;
        const status =
          event.type === 'agent-aborted'
            ? 'cancelled'
            : event.type === 'agent-failed' || (event.type === 'agent-idle' && event.state.error)
              ? 'failed'
              : 'succeeded';
        const rawFailure =
          event.type === 'agent-failed'
            ? event.error
            : event.type === 'agent-idle'
              ? event.state.error
              : undefined;
        const failure = status === 'failed' && rawFailure ? safeAgentError(rawFailure) : undefined;
        if (execution && !terminal.has(execution.status))
          this.store.transaction(() => {
            this.store.put(
              {
                ...execution,
                status,
                ...(failure ? { failure } : {}),
                revision: execution.revision + 1,
                updatedAt: event.at,
              },
              execution.revision,
            );
            this.journal(
              task!,
              `execution.${status}`,
              failure ? { failure } : {},
              task!.id,
              execution.id,
            );
            if (
              (task!.origin !== 'delegated' && task!.origin !== 'onboarding') ||
              Boolean(task!.checkpoint.temporaryTask)
            )
              this.finishTask(task!.id, status, failure?.message, failure);
          });
        this.executions.delete(sessionId);
      }
      if (
        [
          'agent-started',
          'message-completed',
          'agent-idle',
          'agent-aborted',
          'agent-failed',
        ].includes(event.type)
      )
        this.error = null;
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
    }
    const context = this.lastContext.get(sessionId);
    if (task && context?.taskId !== task.id && !event.taskId)
      return {
        ...event,
        taskId: task.id,
        ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
      };
    return this.enrich(event, context);
  }

  finishTask(
    taskId: string,
    status: 'succeeded' | 'failed' | 'cancelled',
    result?: string,
    failure?: HarnessFailure,
  ): HarnessTask | null {
    const task = this.store.get('task', taskId);
    if (!task || terminal.has(task.status)) return task;
    const waiting =
      status === 'succeeded' &&
      ['queued', 'running', 'waiting_owner', 'waiting_children', 'interrupted'].some(
        (childStatus) =>
          this.store.list('task', {
            parentTaskId: taskId,
            workspaceId: task.workspaceId,
            status: childStatus,
            limit: 1,
          }).length > 0,
      );
    const pointedExecutionId = task.checkpoint.lastExecutionId;
    const pointedExecution =
      status === 'failed' && typeof pointedExecutionId === 'string'
        ? this.store.get('execution', pointedExecutionId)
        : null;
    const inheritedFailure =
      pointedExecution?.taskId === task.id &&
      pointedExecution.workspaceId === task.workspaceId &&
      pointedExecution.sessionId === task.sessionId &&
      pointedExecution.runtimeRunId === task.checkpoint.lastRuntimeRunId &&
      pointedExecution.status === 'failed' &&
      pointedExecution.failure
        ? safeAgentError(pointedExecution.failure.code)
        : undefined;
    const safeFailure =
      status === 'failed' ? (failure ? safeAgentError(failure.code) : inheritedFailure) : undefined;
    // A temporary child that asked its parent something and expects the reply is waiting, not done;
    // so is one with messages already queued behind this run. Both resume without a new Task.
    const childWork =
      status === 'succeeded' &&
      (task.checkpoint.temporaryTask !== undefined || task.checkpoint.childWork === true);
    const pendingQuestion =
      status === 'succeeded' &&
      allHarnessRecords(this.store, 'owner_request', {
        taskId,
        status: 'pending',
      }).some((request) => request.deliveryMode === 'nonblocking' && request.checkpointReady);
    const pendingOwnerDelivery =
      status === 'succeeded' &&
      allHarnessRecords(this.store, 'owner_request', { taskId, status: 'answered' }).some(
        (request) =>
          request.deliveryMode === 'nonblocking' &&
          request.checkpointReady &&
          (request.resumeState === 'resuming' || request.resumeState === 'recovery_needed'),
      );
    const settledStatus = waiting
      ? 'waiting_children'
      : pendingQuestion
        ? 'waiting_owner'
        : pendingOwnerDelivery
          ? 'queued'
          : childWork && task.checkpoint.awaitingParent
            ? 'waiting_owner'
            : childWork && this.pendingInput?.(task.sessionId)
              ? 'queued'
              : status;
    const { failure: _priorFailure, ...taskWithoutFailure } = task;
    const next: HarnessTask = {
      ...taskWithoutFailure,
      status: settledStatus,
      checkpoint: { ...task.checkpoint, effectRecoveryPending: false },
      result: (
        safeFailure?.message ??
        (status === 'failed'
          ? (result ?? '')
          : (result ?? String(task.checkpoint.lastAssistantText ?? '')))
      ).slice(0, 100000),
      ...(safeFailure ? { failure: safeFailure } : {}),
      revision: task.revision + 1,
      updatedAt: this.now(),
    };
    this.store.transaction(() => {
      this.store.put(next, task.revision);
      this.journal(
        task,
        `task.${next.status}`,
        safeFailure ? { failure: safeFailure } : {},
        taskId,
        pointedExecution?.id ?? this.executions.get(task.sessionId),
      );
      if (terminal.has(next.status)) this.settleParentWait(next);
    });
    if (terminal.has(next.status)) this.notifySettled(next);
    return next;
  }

  /** Stop also withdraws an interrupted task whose old execution is gone. */
  cancelTask(taskId: string): void {
    const task = this.store.get('task', taskId);
    if (!task || ['succeeded', 'failed', 'cancelled'].includes(task.status)) return;
    this.store.transaction(() => {
      this.store.put(
        { ...task, status: 'cancelled', revision: task.revision + 1, updatedAt: this.now() },
        task.revision,
      );
      this.journal(task, 'task.cancelled', {}, task.id);
      this.settleParentWait(task);
    });
    const cancelled = this.store.get('task', taskId);
    if (cancelled) this.notifySettled(cancelled);
  }

  private settleParentWait(child: HarnessTask): void {
    if (!child.parentTaskId) return;
    const parent = this.store.get('task', child.parentTaskId);
    if (!parent || parent.status !== 'waiting_children') return;
    const pending = ['queued', 'running', 'waiting_owner', 'waiting_children', 'interrupted'].some(
      (status) =>
        this.store.list('task', {
          workspaceId: parent.workspaceId,
          parentTaskId: parent.id,
          status,
          limit: 1,
        }).length,
    );
    if (pending) return;
    // All children have settled, but the manager still needs to reconcile their
    // results. Cancellation must not silently turn the owner's goal into success.
    this.store.put(
      { ...parent, status: 'interrupted', revision: parent.revision + 1, updatedAt: this.now() },
      parent.revision,
    );
    this.journal(parent, 'children.settled', { childTaskId: child.id }, parent.id);
  }

  ownerChanged(request: HarnessOwnerRequest): void {
    const task = this.store.get('task', request.taskId);
    const execution = this.store.get('execution', request.executionId);
    this.store.transaction(() => {
      this.journal(
        request,
        `owner.${request.status}`,
        {
          requestId: request.id,
          question: request.question,
          options: request.options,
          answer: request.answer,
          channel: request.answerChannel,
          resumeState: request.resumeState,
        },
        request.taskId,
        request.executionId,
      );
      if (task && !terminal.has(task.status) && request.deliveryMode !== 'nonblocking')
        this.store.put(
          {
            ...task,
            status: request.status === 'pending' ? 'waiting_owner' : 'running',
            revision: task.revision + 1,
            updatedAt: this.now(),
          },
          task.revision,
        );
      if (execution && !terminal.has(execution.status) && request.deliveryMode !== 'nonblocking')
        this.store.put(
          {
            ...execution,
            status: request.status === 'pending' ? 'waiting_owner' : 'running',
            revision: execution.revision + 1,
            updatedAt: this.now(),
          },
          execution.revision,
        );
    });
  }

  /** Persisted per pending child set; context refresh and model turns cannot refill it. */
  private pendingChildSet(task: HarnessTask): string[] {
    return allHarnessRecords(this.store, 'task', {
      workspaceId: task.workspaceId,
      parentTaskId: task.id,
    })
      .filter((child) => !['succeeded', 'failed', 'cancelled'].includes(child.status))
      .map((child) => child.id)
      .sort();
  }

  shouldYieldForChildren(sessionId: string): boolean {
    const task = this.currentTask(sessionId);
    if (!task) return false;
    const children = this.pendingChildSet(task);
    return (
      children.length > 0 &&
      task.checkpoint.childHealthSet === JSON.stringify(children) &&
      Number(task.checkpoint.childHealthChecks ?? 0) >= 2
    );
  }

  beforeTool(audit: ToolCallAudit): { block?: boolean; reason?: string } | undefined {
    const unavailable = toolUnavailableReason(audit.toolName, audit.args);
    if (unavailable) return { block: true, reason: unavailable };
    if (this.error)
      return {
        block: true,
        reason: 'Work state could not be recorded; retry after storage is available.',
      };
    const context = this.context(audit.sessionId);
    if (!context) return { block: true, reason: 'The tool has no recorded task execution.' };
    const execution = this.store.get('execution', context.executionId);
    const liveRunId = this.externalExecutions
      ? this.liveRuns.get(audit.sessionId)
      : execution?.runtimeRunId;
    if (audit.runId && liveRunId !== audit.runId)
      return { block: true, reason: 'Tool belongs to a stale execution.' };
    const task = this.store.get('task', context.taskId)!;
    if (!task || terminal.has(task.status) || task.checkpoint.admissionClosed === true)
      return { block: true, reason: 'TASK_ADMISSION_CLOSED' };
    const readOnly = this.isReadOnly(audit);
    if (['agent_run_get', 'agent_runs_list', 'agent_run_read_report'].includes(audit.toolName)) {
      const children = this.pendingChildSet(task);
      const args =
        audit.args && typeof audit.args === 'object' ? (audit.args as Record<string, unknown>) : {};
      const monitorsPendingChild = children.some((id) => {
        const child = this.store.get('task', id)!;
        return audit.toolName === 'agent_runs_list'
          ? !args.agentId || args.agentId === child.agentId
          : args.runId === child.legacyRunId;
      });
      if (monitorsPendingChild) {
        const set = JSON.stringify(children);
        const count =
          task.checkpoint.childHealthSet === set
            ? Number(task.checkpoint.childHealthChecks ?? 0)
            : 0;
        if (count >= 2)
          return {
            block: true,
            reason:
              'CHILD_WAIT_REQUIRED: two health checks have been used. Yield; the durable child report or owner input will wake this conversation. Do not cancel the child or poll through another tool.',
          };
        this.checkpoint(task.id, { childHealthSet: set, childHealthChecks: count + 1 });
        this.journal(
          task,
          'children.health_checked',
          { count: count + 1, limit: 2, childTaskIds: children },
          task.id,
          context.executionId,
        );
      }
    }
    const invocation = audit.toolCallId ?? audit.toolName;
    const key = JSON.stringify([audit.sessionId, audit.runId ?? null, invocation]);
    const priorCalls = allHarnessRecords(this.store, 'journal', {
      taskId: context.taskId,
      journalTypes: ['tool.started', 'tool.rejected'],
    });
    if (
      this.invocationStarts.has(key) ||
      priorCalls.some(
        (row) => row.executionId === context.executionId && row.data.invocationId === invocation,
      )
    )
      return { block: true, reason: 'TOOL_INVOCATION_ALREADY_RECORDED' };
    try {
      this.invocationStarts.set(key, {
        at: this.now(),
        context,
        plugin: audit.plugin,
        processGeneration: audit.processGeneration,
        inputSchemaFingerprint: audit.inputSchemaFingerprint,
      });
      this.journal(
        context.binding,
        'tool.started',
        {
          invocationId: invocation,
          toolName: audit.toolName,
          argumentsDigest: digest(audit.args),
          argumentsFingerprint: contextHash(audit.args),
          inputSchemaFingerprint: audit.inputSchemaFingerprint ?? null,
          effect: readOnly
            ? 'read'
            : (audit.plugin?.effectClass ?? toolAuditEffect(audit.toolName, audit.args)),
          contract: resolveToolContract(audit.toolName, audit.args),
          ...(audit.plugin ? { plugin: audit.plugin } : {}),
          ...(audit.processGeneration !== undefined
            ? { processGeneration: audit.processGeneration }
            : {}),
        },
        context.taskId,
        context.executionId,
      );
      return undefined;
    } catch (error) {
      this.invocationStarts.delete(key);
      this.error = error instanceof Error ? error : new Error(String(error));
      return { block: true, reason: 'Tool call could not be recorded.' };
    }
  }

  /** The Agent loop calls this only before a tool handler is dispatched. */
  rejectTool(audit: ToolCallAudit, reasonCode: string): void {
    const invocation = audit.toolCallId ?? audit.toolName;
    const key = JSON.stringify([audit.sessionId, audit.runId ?? null, invocation]);
    const started = this.invocationStarts.get(key);
    const context = started?.context ?? this.context(audit.sessionId);
    if (!context) return;
    const execution = this.store.get('execution', context.executionId);
    const liveRunId = this.externalExecutions
      ? this.liveRuns.get(audit.sessionId)
      : execution?.runtimeRunId;
    if (audit.runId && liveRunId !== audit.runId) return;
    if (
      !started &&
      allHarnessRecords(this.store, 'journal', {
        taskId: context.taskId,
        journalTypes: ['tool.started', 'tool.rejected'],
      }).some(
        (row) => row.executionId === context.executionId && row.data.invocationId === invocation,
      )
    )
      return;
    const plugin = started?.plugin ?? audit.plugin;
    const contract = resolveToolContract(audit.toolName, audit.args);
    const receipt = {
      kind: 'pre_dispatch',
      id: invocation,
      invocationId: invocation,
      toolName: audit.toolName,
      schemaId: plugin?.resultSchemaId ?? contract?.resultSchemaId ?? 'miao.agent.pre-dispatch/1',
      resultVersion: plugin?.resultVersion ?? contract?.resultVersion ?? 1,
      status: 'failed',
      effect: 'not_applied',
      valid: true,
      dispatch: 'not_dispatched',
      authority: 'miao.agent.pre-dispatch/1',
      reasonCode,
    };
    try {
      this.journal(
        context.binding,
        'tool.rejected',
        {
          invocationId: invocation,
          toolName: audit.toolName,
          effect: plugin?.effectClass ?? toolAuditEffect(audit.toolName, audit.args),
          inputSchemaFingerprint: audit.inputSchemaFingerprint ?? null,
          ...(plugin ? { plugin } : {}),
          ...(audit.processGeneration !== undefined
            ? { processGeneration: audit.processGeneration }
            : {}),
          preDispatchReceipt: receipt,
        },
        context.taskId,
        context.executionId,
      );
      this.invocationStarts.delete(key);
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
    }
  }
  afterTool(audit: ToolCallAudit): void {
    // A blocked duplicate must not settle the earlier in-flight invocation with the same call id.
    if (audit.blocked) return;
    const invocation = audit.toolCallId ?? audit.toolName;
    const key = JSON.stringify([audit.sessionId, audit.runId ?? null, invocation]);
    const started = this.invocationStarts.get(key);
    if (!started) return;
    this.invocationStarts.delete(key);
    const context = started.context;
    const execution = this.store.get('execution', context.executionId);
    const late = this.externalExecutions
      ? this.liveRuns.get(audit.sessionId) !== audit.runId ||
        this.context(audit.sessionId)?.executionId !== context.executionId
      : !execution ||
        terminal.has(execution.status) ||
        this.context(audit.sessionId)?.executionId !== context.executionId;
    const details =
      audit.result && typeof audit.result === 'object'
        ? 'details' in audit.result
          ? (audit.result as { details?: Record<string, unknown> }).details
          : null
        : null;
    const resultReceipt =
      details?.receipt ??
      details?.atomicReceipt ??
      (audit.result && typeof audit.result === 'object'
        ? (audit.result as { atomicReceipt?: unknown }).atomicReceipt
        : undefined);
    const plugin = started.plugin;
    const receipt =
      resultReceipt && typeof resultReceipt === 'object'
        ? (resultReceipt as Record<string, unknown>)
        : undefined;
    const verified = Boolean(
      audit.receiptVerified &&
      receipt &&
      receipt.id === invocation &&
      receipt.tool === audit.toolName &&
      (!plugin ||
        (receipt.schemaId === plugin.resultSchemaId &&
          receipt.resultVersion === plugin.resultVersion)),
    );
    const guardedWrite = Boolean(plugin && plugin.effectClass !== 'read');
    const resultStatus =
      late ||
      (guardedWrite && (!verified || (audit.signalAborted && receipt?.effect !== 'not_applied')))
        ? 'unknown'
        : (audit.resultStatus ?? toolResultStatus(audit.result, audit.isError));

    this.journal(
      context.binding,
      resultStatus === 'failed'
        ? 'tool.failed'
        : resultStatus === 'unknown'
          ? 'tool.unknown'
          : resultStatus === 'partial'
            ? 'tool.partial'
            : resultStatus === 'pending'
              ? 'tool.pending'
              : 'tool.completed',
      {
        invocationId: invocation,
        toolName: audit.toolName,
        resultStatus,
        late,
        receiptVerified: verified,
        ...(plugin ? { plugin } : {}),
        ...(verified
          ? { receiptDispatch: receipt?.effect === 'not_applied' ? 'not_dispatched' : 'dispatched' }
          : {}),
        ...(started.processGeneration !== undefined
          ? { processGeneration: started.processGeneration }
          : {}),
        ...(resultReceipt ? { resultReceipt } : {}),
        businessOutcome: 'unverified',
        durationMs: this.now() - started.at,
      },
      context.taskId,
      context.executionId,
    );
  }

  /** Derived from the existing invocation journal; never a second effect ledger. */
  unresolvedEffects(taskId: string): Array<{
    taskId: string;
    executionId: string | null;
    invocationId: string;
    effect: 'unknown' | 'queued' | 'partial';
    status: 'pending' | 'unknown';
  }> {
    const invocations = new Map<
      string,
      {
        taskId: string;
        executionId: string | null;
        invocationId: string;
        effect: 'unknown' | 'queued' | 'partial';
        status: 'pending' | 'unknown';
      }
    >();
    const order = (type: string) =>
      type === 'tool.started'
        ? 0
        : ['tool.unknown', 'tool.pending', 'tool.partial'].includes(type)
          ? 2
          : type === 'tool.reconciled'
            ? 3
            : 1;
    // Journal IDs are random; calls started and completed in the same millisecond still have a causal order.
    const rows = allHarnessRecords(this.store, 'journal', { taskId }).sort(
      (a, b) =>
        a.createdAt - b.createdAt || order(a.type) - order(b.type) || a.id.localeCompare(b.id),
    );
    const pluginGroups = new Map<string, typeof rows>();
    const legacyUnknown = new Set<string>();
    for (const row of rows) {
      if (typeof row.data.invocationId !== 'string') continue;
      const key = `${row.executionId ?? ''}\0${row.data.invocationId}`;
      if (
        row.type === 'tool.started' &&
        row.data.contract === null &&
        row.data.effect === 'unknown' &&
        !pluginInvocationMetadata(row.data.plugin)
      )
        legacyUnknown.add(key);
      if (pluginInvocationMetadata(row.data.plugin) || legacyUnknown.has(key)) {
        if (!pluginGroups.has(key)) pluginGroups.set(key, []);
      }
    }
    for (const row of rows) {
      const invocationId = row.data.invocationId;
      if (typeof invocationId !== 'string') continue;
      const key = `${row.executionId ?? ''}\0${invocationId}`;
      if (pluginGroups.has(key)) {
        pluginGroups.get(key)!.push(row);
        continue;
      }
      if (row.type === 'tool.started')
        invocations.set(key, {
          taskId,
          executionId: row.executionId,
          invocationId,
          effect: 'unknown',
          status: 'pending',
        });
      else if (row.type.startsWith('tool.')) {
        const receipt = row.data.resultReceipt as { valid?: boolean; effect?: string } | undefined;
        const effect = receipt?.effect;
        const refusal = row.data.preDispatchReceipt as
          | {
              authority?: string;
              id?: string;
              invocationId?: string;
              toolName?: string;
              effect?: string;
              status?: string;
              valid?: boolean;
              dispatch?: string;
            }
          | undefined;
        if (
          row.type === 'tool.rejected' &&
          refusal?.authority === 'miao.agent.pre-dispatch/1' &&
          refusal.id === invocationId &&
          refusal.invocationId === invocationId &&
          refusal.toolName === row.data.toolName &&
          refusal.effect === 'not_applied' &&
          refusal.status === 'failed' &&
          refusal.valid === true &&
          refusal.dispatch === 'not_dispatched'
        )
          invocations.delete(key);
        else if (
          row.type === 'tool.unknown' ||
          row.type === 'tool.pending' ||
          row.type === 'tool.partial' ||
          effect === 'unknown' ||
          effect === 'queued' ||
          effect === 'partial'
        )
          invocations.set(key, {
            taskId,
            executionId: row.executionId,
            invocationId,
            effect: effect === 'queued' || effect === 'partial' ? effect : 'unknown',
            status: row.type === 'tool.pending' || effect === 'queued' ? 'pending' : 'unknown',
          });
        else if (
          row.type === 'tool.completed' ||
          (receipt?.valid === true &&
            ['observed', 'committed', 'selected', 'not_applied'].includes(effect ?? ''))
        )
          invocations.delete(key);
        else if (row.type === 'tool.failed')
          invocations.set(key, {
            taskId,
            executionId: row.executionId,
            invocationId,
            effect: 'unknown',
            status: 'unknown',
          });
      }
    }
    for (const [key, group] of pluginGroups) {
      const start = group.find((row) => row.type === 'tool.started');
      const identity = start ?? group.find((row) => row.type === 'tool.rejected') ?? group[0]!;
      const plugin = pluginInvocationMetadata(identity.data.plugin);
      if (typeof identity.data.invocationId !== 'string') continue;
      const invocationId = identity.data.invocationId;
      const unknown = group.some((row) => row.type === 'tool.unknown' || row.data.late === true);
      const rejected = group.some((row) => {
        const proof = row.data.preDispatchReceipt as
          | {
              authority?: string;
              id?: string;
              invocationId?: string;
              toolName?: string;
              dispatch?: string;
              schemaId?: string;
              resultVersion?: number;
              effect?: string;
              status?: string;
              valid?: boolean;
            }
          | undefined;
        return (
          row.type === 'tool.rejected' &&
          proof?.authority === 'miao.agent.pre-dispatch/1' &&
          proof.id === invocationId &&
          proof.invocationId === invocationId &&
          proof.toolName === identity.data.toolName &&
          (plugin
            ? proof.schemaId === plugin.resultSchemaId &&
              proof.resultVersion === plugin.resultVersion
            : typeof proof.schemaId === 'string' &&
              proof.schemaId.length > 0 &&
              Number.isSafeInteger(proof.resultVersion) &&
              Number(proof.resultVersion) > 0) &&
          proof.status === 'failed' &&
          proof.effect === 'not_applied' &&
          proof.valid === true &&
          proof.dispatch === 'not_dispatched'
        );
      });
      if (!plugin) {
        // The exact durable question proves registration, not an answer or authorization.
        const question =
          identity.data.toolName === 'ask_user'
            ? this.store.get('owner_request', invocationId)
            : null;
        if (
          question &&
          question.deliveryMode === 'nonblocking' &&
          question.checkpointReady &&
          question.toolCallId === invocationId &&
          question.taskId === taskId &&
          question.executionId === identity.executionId &&
          question.workspaceId === identity.workspaceId &&
          question.agentId === identity.agentId &&
          question.sessionId === identity.sessionId
        )
          continue;
        // A legacy parent-message call had no native contract. Only an exact,
        // internally reconciled durable delivery can close that historic effect.
        const delivered =
          identity.data.toolName === 'agent_message_parent' &&
          group.some(
            (row) =>
              row.type === 'tool.reconciled' &&
              row.data.authority === 'miao.agent.parent-delivery/1' &&
              row.data.invocationId === invocationId &&
              row.data.taskId === taskId &&
              typeof row.data.inputId === 'string' &&
              row.data.inputId.length > 0 &&
              typeof row.data.parentSessionId === 'string' &&
              row.data.parentSessionId.length > 0,
          );
        if (!unknown && delivered) continue;
        if (!unknown && rejected) continue;
        invocations.set(key, {
          taskId,
          executionId: identity.executionId,
          invocationId,
          effect: 'unknown',
          status: 'unknown',
        });
        continue;
      }
      const completed = [...group]
        .reverse()
        .find((row) => row.type === 'tool.completed' || row.type === 'tool.failed');
      const receipt = completed?.data.resultReceipt as
        | {
            id?: string;
            tool?: string;
            schemaId?: string;
            resultVersion?: number;
            valid?: boolean;
            effect?: string;
            status?: string;
            dataDigest?: string;
          }
        | undefined;
      const bound =
        completed?.data.receiptVerified === true &&
        receipt?.valid === true &&
        receipt.id === invocationId &&
        receipt.tool === identity.data.toolName &&
        receipt.schemaId === plugin.resultSchemaId &&
        receipt.resultVersion === plugin.resultVersion &&
        typeof receipt.dataDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(receipt.dataDigest) &&
        ['returned', 'failed', 'partial', 'unknown', 'pending'].includes(receipt.status ?? '') &&
        (receipt.effect === 'not_applied'
          ? completed?.data.receiptDispatch === 'not_dispatched'
          : completed?.data.receiptDispatch === 'dispatched');
      if (!unknown && rejected) continue;
      if (
        !unknown &&
        completed &&
        ((plugin.effectClass === 'read' && completed.type === 'tool.completed') ||
          (bound &&
            ['observed', 'committed', 'selected', 'not_applied'].includes(receipt?.effect ?? '')))
      )
        continue;
      const pending = group.some((row) => row.type === 'tool.pending');
      const effect =
        receipt?.effect === 'queued' || receipt?.effect === 'partial' ? receipt.effect : 'unknown';
      invocations.set(key, {
        taskId,
        executionId: identity.executionId,
        invocationId,
        effect,
        status: pending ? 'pending' : 'unknown',
      });
    }
    return [...invocations.values()];
  }

  recover(): number {
    let count = 0;
    for (const status of ['running', 'waiting_owner']) {
      for (;;) {
        const executions = this.store.list('execution', { status, limit: 1000 });
        if (!executions.length) break;
        for (const execution of executions) {
          this.store.put(
            {
              ...execution,
              status: 'interrupted',
              revision: execution.revision + 1,
              updatedAt: this.now(),
            },
            execution.revision,
          );
          this.journal(
            execution,
            'execution.interrupted',
            { runtimeRunId: execution.runtimeRunId },
            execution.taskId,
            execution.id,
          );
          count++;
        }
      }
    }
    for (const status of ['running', 'waiting_owner']) {
      for (const task of allHarnessRecords(this.store, 'task', { status })) {
        const prior =
          typeof task.checkpoint.lastExecutionId === 'string'
            ? this.store.get('execution', task.checkpoint.lastExecutionId)
            : null;
        const child =
          task.checkpoint.childWork === true || task.checkpoint.temporaryTask !== undefined;
        // A child that finished its turn and explicitly waits for its parent is not an abandoned run.
        // Main verifies external attempts and their unknown effects again before admitting a reply.
        const safelyYielded =
          status === 'waiting_owner' &&
          child &&
          task.checkpoint.awaitingParent &&
          (prior?.status === 'succeeded' ||
            (!prior && typeof task.checkpoint.neutralExecutionId === 'string'));
        if (!safelyYielded)
          this.store.put(
            { ...task, status: 'interrupted', revision: task.revision + 1, updatedAt: this.now() },
            task.revision,
          );
      }
    }
    return count;
  }

  journal(
    binding: HarnessBinding,
    type: string,
    data: Record<string, unknown>,
    taskId?: string | null,
    executionId?: string | null,
  ): void {
    const at = this.now();
    this.store.put(
      {
        ...this.binding(binding),
        kind: 'journal',
        id: `journal_${randomUUID()}`,
        revision: 0,
        createdAt: at,
        updatedAt: at,
        type,
        data,
        taskId: taskId ?? null,
        executionId: executionId ?? null,
      },
      null,
    );
  }
  describe(sessionId: string): string {
    const task = this.currentTask(sessionId);
    if (!task) return '';
    return (
      `## Current Harness work\nRequester goal: ${JSON.stringify(task.title.slice(0, 2000))}\nOrigin: ${task.origin}; status: ${task.status}.\n` +
      (this.shouldYieldForChildren(sessionId)
        ? 'Child health check budget exhausted. Yield and wait for the durable report or owner input; never poll via another tool.\n'
        : '') +
      'Keep the same business objective across tool turns. On a recovered execution inspect current state before acting; unfinished old tool results are unknown, not confirmed successes.'
    );
  }
  private enrich(
    event: MiaoAgentEvent,
    context?: { taskId: string; executionId: string },
  ): MiaoAgentEvent {
    if (event.taskId) return event;
    if (!context) return event;
    const task = this.store.get('task', context.taskId);
    return {
      ...event,
      ...context,
      ...(task?.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
    };
  }
  private binding(value: HarnessBinding): HarnessBinding {
    return {
      sessionId: value.sessionId,
      workspaceId: value.workspaceId,
      agentId: value.agentId,
      storeId: value.storeId,
    };
  }
}

function digest(args: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(args) ?? '')
    .digest('hex');
}
/** Audit description only; resource permissions are checked by their owning host. */
export function toolEffect(
  name: string,
): 'read' | 'write' | 'navigate' | 'interaction' | 'unknown' {
  return toolAuditEffect(name);
}
