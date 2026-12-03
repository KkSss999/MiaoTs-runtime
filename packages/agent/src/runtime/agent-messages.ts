import {
  AgentMessageSenderSchema,
  type AgentMessageSender,
  type AgentQueuedInput,
  type AgentSendReceipt,
  type HarnessTask,
  type MiaoAgentSession,
} from '../foundation/contracts/index';
import { createHash } from 'node:crypto';
import { AgentRuntimeAdmissionError, AgentRuntimeError } from '../errors/agent-errors';
import type { ChildWork } from './child-work';

/**
 * How one Miao reaches another, and which Task a received message belongs to.
 *
 * Delivery uses the recipient's durable input journal. Agent messages steer a working recipient,
 * while the journal keeps each message's identity and recovery receipt, and the recipient
 * sees who sent it. Admission is the other half: a message lands on the sender's parent Task when
 * there is one, otherwise on a delivery Task of its own, and never answers a question the recipient
 * is still waiting on.
 *
 * Argument validation and audience rules for the messaging tools stay in `AgentRuntime`; this is
 * only transport plus the admission decision.
 */

export interface MessagePort {
  agentsGet(
    agentId: string,
  ): Promise<{ id: string; workspaceId: string; name?: string | null } | undefined>;
  listSessions(): Promise<MiaoAgentSession[]>;
  prepareInput(sessionId: string): Promise<void>;
  sendToQueue(
    input: { requestId: string; sessionId: string; mode: 'queue' | 'steer'; text: string },
    source: 'agent',
    sender: AgentMessageSender,
  ): Promise<AgentSendReceipt>;
  /** The runtime's single send path, so a child notice cannot take a second one. */
  sendAgentMessage(input: {
    requestId: string;
    sender: AgentMessageSender;
    toSessionId: string;
    mode: 'queue' | 'steer';
    text: string;
    prewrapped?: boolean;
  }): Promise<AgentSendReceipt>;
  childWork: ChildWork;
  /** A temporary-task binding, the older half of "this Session is a child". */
  temporaryBinding(sessionId: string): unknown;
  /** Durable journal write for a Session that may not have a Task yet. */
  journal(record: MiaoAgentSession, type: string, data: Record<string, unknown>): void;
  records(filter: { sessionId: string; journalTypes: string[] }): Array<{
    sessionId: string;
    workspaceId: string;
    agentId: string | null;
    data: Record<string, unknown>;
  }>;
  getTask(taskId: string): HarnessTask | null | undefined;
  currentTask(sessionId: string): HarnessTask | null | undefined;
  hasNonblockingQuestion(taskId: string): boolean;
  checkpoint(taskId: string, patch: Record<string, unknown>): void;
  resumeTask(taskId: string): HarnessTask;
  /** A Host-authored turn in an existing Session. */
  prepare(record: MiaoAgentSession, spec: Record<string, unknown>): HarnessTask;
  rootTaskOf(task: HarnessTask): HarnessTask;
  /** The current domain authorization for a private work Session ends when its parent answers. */
  releaseSessionWork(sessionId: string): void;
  /** Display wording belongs to the application; the runtime only knows the role. */
  senderLabel(sender: {
    role: AgentMessageSender['role'];
    name: string | null;
    agentId: string;
  }): string;
  senderNotice(sender: {
    role: AgentMessageSender['role'];
    name: string | null;
    agentId: string;
    text: string;
    replyHint?: string;
  }): string;
  emitTask(task: HarnessTask): void;
  now(): number;
}

const TERMINAL = ['succeeded', 'failed', 'cancelled', 'waiting_owner'];

export class AgentMessages {
  constructor(private readonly port: MessagePort) {}

  /** Who is sending: the role and label the recipient will see. */
  async sender(session: MiaoAgentSession, taskId: string | null): Promise<AgentMessageSender> {
    const owner = session.agentId ? await this.port.agentsGet(session.agentId) : undefined;
    if (!owner || owner.workspaceId !== session.workspaceId)
      throw new AgentRuntimeError('INVALID_COMMAND', 'The sending Miao is unavailable.');
    const temporary =
      this.port.temporaryBinding(session.id) !== null ||
      this.port.childWork.parent(session.id) !== null;
    const role = temporary ? 'temporary' : 'agent';
    const label = this.port
      .senderLabel({ role, name: owner.name?.trim() || null, agentId: owner.id })
      .slice(0, 80);
    const relation = role === 'temporary' ? this.port.childWork.relation(session.id) : null;
    return {
      role,
      agentId: owner.id,
      sessionId: session.id,
      taskId,
      label: label.slice(0, 80),
      ...(relation ? { childId: relation.childId, parentId: relation.parentId ?? owner.id } : {}),
    };
  }

  /**
   * The one way a Miao talks to another: a durable steer into the recipient Session. The recipient
   * sees who sent it; idempotency and recovery remain owned by the input journal.
   */
  async send(input: {
    requestId: string;
    sender: AgentMessageSender;
    toSessionId: string;
    mode: 'queue' | 'steer';
    text: string;
    replyHint?: string;
    prewrapped?: boolean;
  }): Promise<AgentSendReceipt> {
    const senderAgent = await this.port.agentsGet(input.sender.agentId);
    const target = (await this.port.listSessions()).find((item) => item.id === input.toSessionId);
    if (!senderAgent || !target || target.workspaceId !== senderAgent.workspaceId)
      throw new AgentRuntimeError(
        'SESSION_NOT_FOUND',
        'The recipient conversation is unavailable.',
      );
    if (this.port.childWork.isUnloaded(target.id) || this.port.childWork.isUnloading(target.id))
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The recipient child was explicitly unloaded; only its history remains available.',
      );
    await this.port.prepareInput(input.toSessionId);
    const senderName = senderAgent.name?.trim() || null;
    const text = input.prewrapped
      ? input.text
      : this.port.senderNotice({
          role: input.sender.role,
          name: senderName,
          agentId: senderAgent.id,
          text: input.text,
          ...(input.replyHint ? { replyHint: input.replyHint } : {}),
        });
    return this.port.sendToQueue(
      { requestId: input.requestId, sessionId: input.toSessionId, mode: input.mode, text },
      'agent',
      input.sender,
    );
  }

  /** Freeze the whole envelope before enqueue so a crash or rename cannot change an idempotent delivery. */
  async deliverChildNotice(
    child: MiaoAgentSession,
    parent: MiaoAgentSession,
    requestId: string,
    taskId: string | null,
    body: string,
  ): Promise<void> {
    const outbox = () =>
      this.port
        .records({ sessionId: child.id, journalTypes: ['session.child-work-outbox'] })
        .find((row) => row.data.requestId === requestId);
    let saved = outbox();
    if (!saved) {
      const sender = await this.sender(child, taskId);
      const owner = await this.port.agentsGet(sender.agentId);
      const text = this.port.senderNotice({
        role: sender.role,
        name: owner?.name?.trim() || null,
        agentId: sender.agentId,
        text: body,
      });
      this.port.journal(child, 'session.child-work-outbox', {
        requestId,
        parentSessionId: parent.id,
        sender,
        text,
      });
      saved = outbox();
    }
    const sender = AgentMessageSenderSchema.parse(saved?.data.sender);
    if (
      !saved ||
      saved.workspaceId !== child.workspaceId ||
      saved.agentId !== child.agentId ||
      saved.data.parentSessionId !== parent.id ||
      sender.sessionId !== child.id ||
      sender.agentId !== child.agentId ||
      parent.workspaceId !== child.workspaceId ||
      this.port.childWork.relation(child.id)?.parentAgentId !== parent.agentId ||
      typeof saved.data.text !== 'string'
    )
      throw new AgentRuntimeError('INVALID_COMMAND', 'Child message delivery binding mismatch.');
    await this.port.sendAgentMessage({
      requestId,
      sender,
      toSessionId: parent.id,
      mode: 'steer',
      text: saved.data.text,
      prewrapped: true,
    });
  }

  /** The Task a received Miao message belongs to: its sender's parent Task when that is this
   * Session's own open Task, otherwise a delivery Task of its own. A Task already waiting on the
   * user is never resumed by someone else's message; its question stays answerable. */
  admitMessage(record: MiaoAgentSession, sender: AgentMessageSender): HarnessTask {
    const relation = this.port.childWork.parent(record.id);
    const current = this.port.currentTask(record.id);
    if (
      relation?.parentSessionId === sender.sessionId &&
      current?.checkpoint.childWork === true &&
      current.checkpoint.awaitingParent
    ) {
      this.port.checkpoint(current.id, { awaitingParent: null });
      return this.port.resumeTask(current.id);
    }
    const source = sender.taskId ? this.port.getTask(sender.taskId) : null;
    const parent = source?.parentTaskId ? this.port.getTask(source.parentTaskId) : null;
    if (
      parent &&
      parent.sessionId === record.id &&
      (!TERMINAL.includes(parent.status) ||
        (parent.status === 'waiting_owner' && this.port.hasNonblockingQuestion(parent.id)))
    )
      return this.port.resumeTask(parent.id);
    // The sender is message provenance, not the parent of the recipient's delivery turn.
    // Reversing that edge makes a child wait for its own parent's notification handler.
    return this.port.prepare(record, {
      title: `接收${sender.label}的消息`,
      origin: 'report_delivery',
    });
  }

  /** A batch has one recipient Task; no individual sender can claim the others' work. */
  admitBatch(record: MiaoAgentSession, messages: readonly AgentQueuedInput[]): HarnessTask {
    const current = this.port.currentTask(record.id);
    const admitted = current?.checkpoint.inputBatch as Array<{ inputId: string }> | undefined;
    if (
      current &&
      !TERMINAL.includes(current.status) &&
      Array.isArray(admitted) &&
      admitted.length === messages.length &&
      admitted.every((item, index) => item.inputId === messages[index]!.id)
    )
      return current.status === 'interrupted' ? this.port.resumeTask(current.id) : current;
    const parents = messages.map((message) => {
      const sender = AgentMessageSenderSchema.parse(message.sender);
      const source = sender.taskId ? this.port.getTask(sender.taskId) : null;
      return source?.parentTaskId ? this.port.getTask(source.parentTaskId) : null;
    });
    const parent = parents[0];
    if (
      parent &&
      parents.every((item) => item?.id === parent.id) &&
      parent.sessionId === record.id &&
      parent.workspaceId === record.workspaceId &&
      parent.agentId === record.agentId &&
      (!TERMINAL.includes(parent.status) ||
        (parent.status === 'waiting_owner' && this.port.hasNonblockingQuestion(parent.id)))
    )
      return this.port.resumeTask(parent.id);
    return this.port.prepare(record, {
      title: `Receive ${messages.length} queued Miao messages`,
      origin: 'report_delivery',
    });
  }

  /**
   * Admission runs inside the child's durable queue, not in the sending parent's turn.
   * A new round retains the same child/context without reopening a terminal work record.
   */
  admitChildMessage(
    record: MiaoAgentSession,
    sender: AgentMessageSender,
    inputId: string,
    text: string,
  ): HarnessTask {
    const relation = this.port.childWork.relation(record.id);
    if (
      !relation ||
      relation.parentSessionId !== sender.sessionId ||
      sender.agentId !== relation.parentAgentId ||
      relation.ownerAgentId !== record.agentId ||
      this.port.childWork.isUnloaded(record.id)
    )
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'The child message does not belong to its registered parent.',
      );
    const current = this.port.currentTask(record.id);
    if (current && !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(current.status)) {
      this.port.checkpoint(current.id, {
        parentMessageAdmitted: { inputId, parentSessionId: sender.sessionId, at: this.port.now() },
      });
      if (current.checkpoint.awaitingParent) {
        this.port.checkpoint(current.id, { awaitingParent: null });
        return this.port.resumeTask(current.id);
      }
      return this.port.getTask(current.id)!;
    }
    const id = `child-turn:${createHash('sha256').update(`${record.id}\0${inputId}`).digest('hex').slice(0, 40)}`;
    const parent = sender.taskId ? this.port.getTask(sender.taskId) : null;
    const parentTaskId =
      parent?.sessionId === relation.parentSessionId &&
      parent.workspaceId === record.workspaceId &&
      parent.agentId === relation.parentAgentId &&
      !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(parent.status)
        ? parent.id
        : null;
    const seed = relation.taskId ? this.port.getTask(relation.taskId) : null;
    this.port.releaseSessionWork(record.id);
    const task = this.port.prepare(record, {
      id,
      title: text,
      origin: 'report_delivery',
      parentTaskId,
      requestedByAgentId: sender.agentId,
      checkpoint: {
        childWork: true,
        childMessage: {
          childId: relation.childId,
          parentSessionId: relation.parentSessionId,
          inputId,
          previousTaskId: current?.id ?? null,
        },
        ...(relation.kind === 'temporary'
          ? {
              temporaryTask: {
                ...(seed?.checkpoint.temporaryTask as object),
                rootTaskId: parentTaskId && parent ? this.port.rootTaskOf(parent).id : id,
              },
            }
          : {}),
      },
    });
    this.port.emitTask(task);
    return task;
  }

  assertChildMessageAdmission(sessionId: string, taskId: string, parentSessionId: string): void {
    const task = this.port.getTask(taskId);
    if (
      !task ||
      task.sessionId !== sessionId ||
      this.port.currentTask(sessionId)?.id !== taskId ||
      this.port.childWork.parent(sessionId)?.parentSessionId !== parentSessionId ||
      this.port.childWork.isUnloaded(sessionId) ||
      ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status)
    )
      throw new AgentRuntimeError(
        'ABORTED',
        'The child work stopped or was unloaded before message admission completed.',
      );
  }

  /** Read-only guards before a child message may checkpoint or enqueue anything. */
  async assertMessageTargetAdmission(
    child: MiaoAgentSession,
    targetSessionId: string,
  ): Promise<void> {
    const owner = child.agentId ? await this.port.agentsGet(child.agentId) : null;
    const target = (await this.port.listSessions()).find((row) => row.id === targetSessionId);
    if (
      !owner ||
      owner.workspaceId !== child.workspaceId ||
      !target ||
      target.workspaceId !== owner.workspaceId
    )
      throw new AgentRuntimeAdmissionError(
        'SESSION_NOT_FOUND',
        'The parent conversation or sending Miao is unavailable.',
      );
    if (
      this.port.childWork.isUnloaded(child.id) ||
      this.port.childWork.isUnloaded(target.id) ||
      this.port.childWork.isUnloading(child.id) ||
      this.port.childWork.isUnloading(target.id)
    )
      throw new AgentRuntimeAdmissionError(
        'INVALID_COMMAND',
        'The child message channel was explicitly unloaded.',
      );
  }
}
