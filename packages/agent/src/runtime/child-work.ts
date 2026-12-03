import { createHash } from 'node:crypto';
import type { HarnessTask, MiaoAgentSession } from '../foundation/contracts/index';
import { type ChildWorkHost } from './child-work-recovery';
import { AgentRuntimeError } from '../errors/agent-errors';
import type { HarnessStore } from '../harness/store';

/**
 * The durable parent/child relations every other part of the runtime has to consult.
 *
 * A child Miao outlives the Task that created it, so "is this Session a child, of whom, and is it
 * unloaded" cannot be answered from the Task alone: the answer is a journal row plus the Tasks on
 * that Session. That question is asked from about thirty places — the prompt guard, the tool
 * assembly, the messaging routes, unload admission, the relation summary injected into a parent's
 * prompt — and every one of those call sites used to read the journal and the unload map itself.
 *
 * Keeping the reads here means one definition of "registered child", one definition of "unloaded",
 * and one place where a Task is reconciled against the Host's settlement. The messaging tools
 * themselves stay in `AgentRuntime`: they are conversation work, not relation bookkeeping.
 */

export interface ChildWorkRelation {
  childId: string;
  parentId: string | null;
  ownerAgentId: string | null;
  parentAgentId: string | null;
  parentTaskId: string | null;
  parentSessionId: string | null;
  kind: string;
  taskId: string | null;
  source: string | null;
}

export interface ChildTaskBinding {
  taskId: string;
  parentTaskId: string | null;
  rootTaskId: string;
}

export interface ChildWorkPort {
  store(): HarnessStore;
  currentTask(sessionId: string): HarnessTask | null | undefined;
  finishTask(
    taskId: string,
    status: 'succeeded' | 'failed' | 'cancelled',
    result: string,
  ): HarnessTask | null | undefined;
  journalFor(session: MiaoAgentSession, type: string, data: Record<string, unknown>): void;
  journalTask(task: HarnessTask, type: string, data: Record<string, unknown>): void;
  emitTask(task: HarnessTask): void;
  rootTaskOf(task: HarnessTask): HarnessTask;
  now(): number;
  /** Session facts the reconciliation needs; `idle` is true when nothing is running or queued. */
  isSessionBusy(sessionId: string): boolean;
  /** The discovery projection reads sessions and Tasks; those stay the caller's to supply. */
  sessions(): Promise<MiaoAgentSession[]>;
  /**
   * The tools this Session was given, with the record they came from. `null` means the answer is
   * not known — a child that never assembled a prompt, or one whose history is unreadable — which
   * must not be reported as an empty list.
   */
  toolsFor(sessionId: string): {
    tools: readonly string[];
    source: 'live' | 'persisted';
    taskId: string | null;
    assembledAt: number | null;
  } | null;
  getTask(taskId: string): HarnessTask | null | undefined;
  tasks(sessionId: string): HarnessTask[];
}

/** One journal-scoped record reader, with the shape the harness store returns. */
type Record_ = {
  sessionId: string;
  workspaceId: string;
  agentId: string | null;
  createdAt: number;
  type?: string;
  data: Record<string, unknown>;
};

export class ChildWork {
  private hostValue: ChildWorkHost | null = null;
  private defaultHost: ChildWorkHost | null = null;
  private releaseHost?: () => void;
  private readonly unloads = new Map<string, Promise<unknown>>();
  /** A session/task binding is written once and never changes, so a hit is cached for the process. */
  private readonly bindings = new Map<string, ChildTaskBinding>();

  constructor(
    private readonly port: ChildWorkPort,
    private readonly records: (filter: {
      workspaceId?: string;
      sessionId?: string;
      journalTypes: string[];
    }) => Record_[],
  ) {}

  setHost(host: ChildWorkHost): () => void {
    if (this.hostValue)
      throw new AgentRuntimeError('INVALID_COMMAND', 'A child lifecycle Host is already attached.');
    let active = true;
    const assertAttached = () => {
      if (!active)
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'The child lifecycle Host has been detached.',
        );
    };
    // A retained port cannot call a Host after its registration is released.
    const bound: ChildWorkHost = {
      stop: (taskId) => {
        assertAttached();
        return host.stop(taskId);
      },
      canUnload: (taskId) => {
        assertAttached();
        return host.canUnload(taskId);
      },
      ...(host.settlement
        ? {
            settlement: (taskId: string) => {
              assertAttached();
              return host.settlement!(taskId);
            },
          }
        : {}),
      ...(host.recover
        ? {
            recover: (...args: Parameters<NonNullable<ChildWorkHost['recover']>>) => {
              assertAttached();
              return host.recover!(...args);
            },
          }
        : {}),
    };
    this.hostValue = bound;
    const release = () => {
      if (!active) return;
      active = false;
      if (this.hostValue === bound) this.hostValue = null;
    };
    this.releaseHost = release;
    return release;
  }
  hasExternalHost(): boolean {
    return this.hostValue !== null;
  }
  setDefaultHost(host: ChildWorkHost): void {
    this.defaultHost = host;
  }
  clearHost(): void {
    this.releaseHost?.();
    this.defaultHost = null;
  }
  get host(): ChildWorkHost | null {
    return this.hostValue ?? this.defaultHost;
  }
  /** Drop the cached session/task binding for a Session that no longer exists. */
  forget(sessionId: string): void {
    this.bindings.delete(sessionId);
  }

  /** In-flight unloads, so a second unload request waits instead of starting a parallel one. */
  pendingUnload(sessionId: string): Promise<unknown> | undefined {
    return this.unloads.get(sessionId);
  }
  trackUnload(sessionId: string, operation: Promise<unknown>): Promise<unknown> {
    this.unloads.set(sessionId, operation);
    void operation
      .finally(() => {
        if (this.unloads.get(sessionId) === operation) this.unloads.delete(sessionId);
      })
      .catch(() => undefined);
    return operation;
  }
  isUnloading(sessionId: string): boolean {
    return this.unloads.has(sessionId);
  }

  childId(workspaceId: string, sessionId: string): string {
    return `child_${createHash('sha256').update(`${workspaceId}\0${sessionId}`).digest('hex').slice(0, 40)}`;
  }

  relation(sessionId: string): ChildWorkRelation | null {
    const row = this.records({ sessionId, journalTypes: ['session.child-work'] }).find(
      (item) => item.sessionId === sessionId,
    );
    if (!row) return null;
    const parentAgentId =
      typeof row.data.parentAgentId === 'string'
        ? row.data.parentAgentId
        : typeof row.data.parentId === 'string'
          ? row.data.parentId
          : row.agentId;
    return {
      childId: this.childId(row.workspaceId, sessionId),
      parentId: parentAgentId,
      parentAgentId,
      ownerAgentId: row.agentId,
      parentTaskId: typeof row.data.parentTaskId === 'string' ? row.data.parentTaskId : null,
      parentSessionId:
        typeof row.data.parentSessionId === 'string' ? row.data.parentSessionId : null,
      kind: typeof row.data.kind === 'string' ? row.data.kind : 'temporary',
      taskId: typeof row.data.taskId === 'string' ? row.data.taskId : null,
      source: typeof row.data.source === 'string' ? row.data.source : null,
    };
  }

  parent(sessionId: string): { parentSessionId: string; kind: 'temporary' | 'routine' } | null {
    const relation = this.relation(sessionId);
    return relation?.parentSessionId &&
      (relation.kind === 'temporary' || relation.kind === 'routine')
      ? { parentSessionId: relation.parentSessionId, kind: relation.kind }
      : null;
  }

  register(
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
    const existing = this.relation(session.id);
    if (existing) {
      if (
        existing.parentSessionId !== input.parentSessionId ||
        existing.kind !== input.kind ||
        existing.taskId !== input.taskId ||
        (input.parentAgentId !== undefined && existing.parentAgentId !== input.parentAgentId) ||
        (input.parentTaskId !== undefined && existing.parentTaskId !== input.parentTaskId)
      )
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'This child session is already registered to a different parent or work item.',
        );
      return;
    }
    if (this.records({ sessionId: session.id, journalTypes: ['session.child-work'] }).length)
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The child session has an invalid existing parent relation.',
      );
    this.port.journalFor(session, 'session.child-work', {
      ...input,
      childId: this.childId(session.workspaceId, session.id),
      parentId: input.parentAgentId ?? session.agentId,
      parentAgentId: input.parentAgentId ?? session.agentId,
      parentTaskId: input.parentTaskId ?? null,
    });
  }

  /** Unloaded is a Task fact, not a Session flag: only an explicit unload writes it. */
  isUnloaded(sessionId: string): boolean {
    return this.port
      .store()
      .list('task', { sessionId })
      .some((task) => typeof task.checkpoint.childUnloadedAt === 'number');
  }

  /** A session/task binding is written once and never changes, so a hit is cached for the process. */
  bindingForSession(sessionId: string): ChildTaskBinding | null {
    const current = this.port.currentTask(sessionId);
    if (current?.checkpoint.childMessage && current.checkpoint.temporaryTask) {
      return {
        taskId: current.id,
        parentTaskId: current.parentTaskId,
        rootTaskId: this.port.rootTaskOf(current).id,
      };
    }
    const cached = this.bindings.get(sessionId);
    if (cached) return cached;
    const binding = this.records({ sessionId, journalTypes: ['session.task-work'] }).find(
      (record) => record.sessionId === sessionId,
    );
    if (
      !binding ||
      typeof binding.data.taskId !== 'string' ||
      (binding.data.parentTaskId !== null && typeof binding.data.parentTaskId !== 'string') ||
      typeof binding.data.rootTaskId !== 'string'
    )
      return null;
    const value = {
      taskId: binding.data.taskId,
      parentTaskId:
        typeof binding.data.parentTaskId === 'string' ? binding.data.parentTaskId : null,
      rootTaskId: binding.data.rootTaskId,
    };
    this.bindings.set(sessionId, value);
    return value;
  }

  /** childId addresses a retained Miao; historical taskId remains a compatible lookup key. */
  target(
    parentSessionId: string,
    targetId: string,
  ): { sessionId: string; task: HarnessTask | null } | null {
    const task = this.port.store().get('task', targetId);
    const row = task
      ? null
      : this.records({ journalTypes: ['session.child-work'] }).find(
          (item) =>
            item.data.parentSessionId === parentSessionId &&
            this.childId(item.workspaceId, item.sessionId) === targetId,
        );
    const sessionId = task?.sessionId ?? row?.sessionId;
    const relation = sessionId ? this.relation(sessionId) : null;
    if (
      !sessionId ||
      relation?.parentSessionId !== parentSessionId ||
      !['temporary', 'routine'].includes(relation.kind)
    )
      return null;
    return { sessionId, task: task ?? this.port.currentTask(sessionId) ?? null };
  }

  /** The live relation summary injected into a parent's prompt; a hint, not an authority. */
  summary(sessionId: string, workspaceId: string): string {
    const rows = this.records({ workspaceId, journalTypes: ['session.child-work'] })
      .filter((row) => row.data.parentSessionId === sessionId && !this.isUnloaded(row.sessionId))
      .slice(-8);
    if (!rows.length) return '';
    const children = rows.map((row) => {
      const taskId = typeof row.data.taskId === 'string' ? row.data.taskId : null;
      const kind = row.data.kind === 'routine' ? 'Child work' : 'Temporary task';
      const task =
        this.port.currentTask(row.sessionId) ??
        (taskId ? this.port.store().get('task', taskId) : null) ??
        (row.data.kind === 'routine'
          ? this.port
              .store()
              .list('task', { workspaceId, sessionId: row.sessionId })
              .sort((a, b) => b.updatedAt - a.updatedAt)[0]
          : null);
      return `- ${kind}: ${task?.title ?? String(row.data.title ?? 'Work')}; Child Miao ID ${this.childId(row.workspaceId, row.sessionId)}; Parent Miao ID ${row.agentId}; status ${task?.status ?? 'available'}${task ? `; current Task ID ${task.id}` : ''}. Use agent_message_task with childId for further conversation and agent_task_read_report for saved results. A settled Task does not unload this child; do not create a duplicate.`;
    });
    return `Registered child work (live relation summary):\n${children.join('\n')}`;
  }

  /**
   * Settle a Task the Host has already settled, when the runtime never saw it.
   *
   * Only when nobody is working here, no input is queued, the Host says the child may be unloaded,
   * and the recovered identity matches. Business success alone never authorises this.
   */
  /**
   * Registered children of one conversation, reconciled against the Host's settlement.
   *
   * This is discovery, not bookkeeping: it answers "what work did I start" for the parent's prompt,
   * the tools and the renderer from the same relations `parent`/`relation` use, so a child that was
   * unloaded, reconciled or resumed cannot look different in one view than in another.
   */
  async list(
    parentSessionId: string,
    includeUnloaded = false,
  ): Promise<
    Array<{
      childId: string;
      parentId: string;
      ownerAgentId: string | null;
      parentAgentId: string;
      parentSessionId: string;
      parentTaskId: string | null;
      taskId: string | null;
      sessionId: string;
      kind: 'temporary' | 'routine';
      status: string;
      title: string;
      /**
       * The tool names this child was given. `null` when that is not known; `toolsSource` says
       * whether they came from the live plan or the assembled record, and for which Task.
       */
      tools: readonly string[] | null;
      toolsSource: 'live' | 'persisted' | 'unknown';
      toolsTaskId: string | null;
      toolsAssembledAt: number | null;
      createdAt: number;
      unloaded: boolean;
    }>
  > {
    const parent = (await this.port.sessions()).find((item) => item.id === parentSessionId);
    if (!parent?.agentId)
      throw new AgentRuntimeError('SESSION_NOT_FOUND', 'The parent conversation is unavailable.');
    const rows = this.records({
      workspaceId: parent.workspaceId,
      journalTypes: ['session.child-work'],
    });
    return rows
      .filter(
        (row) =>
          row.type === 'session.child-work' &&
          row.data.parentSessionId === parentSessionId &&
          this.relation(row.sessionId)?.parentAgentId === parent.agentId &&
          (includeUnloaded || !this.isUnloaded(row.sessionId)),
      )
      .map((row) => {
        const kind = row.data.kind === 'routine' ? ('routine' as const) : ('temporary' as const);
        const taskId = typeof row.data.taskId === 'string' ? row.data.taskId : null;
        let task =
          this.port.currentTask(row.sessionId) ??
          (taskId ? this.port.getTask(taskId) : null) ??
          (kind === 'routine'
            ? this.port.tasks(row.sessionId).sort((a, b) => b.updatedAt - a.updatedAt)[0]
            : null);
        if (task) task = this.reconcile(task);
        return {
          childId: this.childId(row.workspaceId, row.sessionId),
          parentId: parent.agentId!,
          parentAgentId: parent.agentId!,
          ownerAgentId: row.agentId,
          parentSessionId,
          parentTaskId: task?.parentTaskId ?? this.relation(row.sessionId)?.parentTaskId ?? null,
          taskId: task?.id ?? taskId,
          sessionId: row.sessionId,
          kind,
          unloaded: this.isUnloaded(row.sessionId),
          status: task?.status ?? 'available',
          title: task?.title ?? String(row.data.title ?? 'Child work'),
          // The assembled list for that child, not a policy summary of it. An unavailable list
          // stays null: reporting it as empty would read as "this child has no tools".
          ...((): {
            tools: readonly string[] | null;
            toolsSource: 'live' | 'persisted' | 'unknown';
            toolsTaskId: string | null;
            toolsAssembledAt: number | null;
          } => {
            const assembled = this.port.toolsFor(row.sessionId);
            return assembled
              ? {
                  tools: [...assembled.tools].sort(),
                  toolsSource: assembled.source,
                  toolsTaskId: assembled.taskId,
                  toolsAssembledAt: assembled.assembledAt,
                }
              : {
                  tools: null,
                  toolsSource: 'unknown',
                  toolsTaskId: null,
                  toolsAssembledAt: null,
                };
          })(),
          createdAt: row.createdAt,
        };
      })
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  reconcile(task: HarnessTask): HarnessTask {
    const host = this.host;
    if (!['queued', 'running'].includes(task.status) || !host?.settlement) return task;
    const current = this.port.currentTask(task.sessionId);
    if (current && current.id !== task.id) return task;
    if (this.port.isSessionBusy(task.sessionId)) return task;
    if (!host.canUnload(task.id)) return task;
    const recovery = host.recover?.(task, host.settlement(task.id));
    if (!recovery) return task;
    const settled = this.port.finishTask(task.id, recovery.status, recovery.result);
    if (settled && settled.status === recovery.status) {
      this.port.journalTask(settled, 'task.external-report-reconciled', {
        reportId: recovery.reportId,
        executionId: task.checkpoint.neutralExecutionId,
        previousStatus: task.status,
      });
      this.port.emitTask(settled);
    }
    return settled ?? task;
  }
}
