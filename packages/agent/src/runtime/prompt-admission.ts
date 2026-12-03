import {
  isAgentMessageSender,
  type AgentMessageSender,
  type AgentQueuedInput,
  type HarnessBinding,
  type HarnessTask,
  type MiaoAgentSession,
} from '../foundation/contracts/index';
import { AgentRuntimeError, AgentRuntimeAdmissionError } from '../errors/agent-errors';
import type { HarnessRuntimeAuthority } from '../harness/authority';
import type { AgentManagerOptions } from './agent-manager';

interface PromptAdmissionPorts {
  harness: Pick<HarnessRuntimeAuthority, 'currentTask' | 'checkpoint' | 'beforePrompt'>;
  isUnloaded(sessionId: string): boolean;
  parentSession(sessionId: string): string | null | undefined;
  prepareIdentity(session: MiaoAgentSession): Promise<void>;
  temporaryBinding(sessionId: string): { taskId: string; parentTaskId: string | null } | null;
  assertTemporary(sessionId: string, taskId: string, parentTaskId: string | null): HarnessTask;
  assertChild(sessionId: string, taskId: string, senderSessionId: string): unknown;
  admitChild(
    session: MiaoAgentSession,
    sender: AgentMessageSender,
    inputId: string,
    text: string,
  ): HarnessTask;
  admitAgent(session: MiaoAgentSession, sender: AgentMessageSender): HarnessTask;
  admitAgentBatch(session: MiaoAgentSession, batch: readonly AgentQueuedInput[]): HarnessTask;
  admitContinuation(
    session: MiaoAgentSession,
    input: NonNullable<Parameters<NonNullable<AgentManagerOptions['beforePrompt']>>[2]>,
    text: string,
  ): Promise<HarnessTask>;
  associateInputs(sessionId: string, inputIds: readonly string[], taskId: string): Promise<void>;
  isHostWork(sessionId: string): boolean;
  binding(session: MiaoAgentSession): HarnessBinding;
  prepare(task: HarnessTask): Promise<void>;
}

/** Admits one durable input batch and rechecks authority around asynchronous preparation. */
export class PromptAdmission {
  private readonly harness: PromptAdmissionPorts['harness'];
  constructor(private readonly port: PromptAdmissionPorts) {
    this.harness = port.harness;
  }
  before: NonNullable<AgentManagerOptions['beforePrompt']> = async (record, text, input) => {
    if (this.port.isUnloaded(record.id))
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'This child Miao was explicitly unloaded. Its history remains readable; create new work only when authorized.',
      );
    const batch = input?.messages;
    const recordBatch = async (task: HarnessTask) => {
      const inputs =
        batch?.map((message) => ({
          inputId: message.id,
          source: message.source ?? 'owner',
          ...(message.sender ? { sender: message.sender } : {}),
        })) ??
        (input?.inputId
          ? [
              {
                inputId: input.inputId,
                source: input.source ?? 'owner',
                ...(input.sender ? { sender: input.sender } : {}),
              },
            ]
          : []);
      if (inputs.length) {
        this.harness.checkpoint(task.id, { inputBatch: inputs });
        await this.port.associateInputs(
          record.id,
          inputs.map((message) => message.inputId),
          task.id,
        );
      }
      return task;
    };
    if (input?.continuation || batch?.some((message) => message.continuation)) {
      if (batch && batch.length !== 1)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'A Task continuation must be delivered separately.',
        );
      const continuationInput = batch?.[0]
        ? {
            inputId: batch[0].id,
            source: batch[0].source,
            sender: batch[0].sender,
            continuation: batch[0].continuation,
          }
        : input;
      if (!continuationInput)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The continuation input is unavailable.',
        );
      await this.port.prepareIdentity(record);
      const task = await recordBatch(
        await this.port.admitContinuation(record, continuationInput, text),
      );
      await this.port.prepare(task);
      return;
    }
    if (
      input?.source === 'agent' &&
      isAgentMessageSender(input.sender) &&
      this.port.parentSession(record.id) === input.sender.sessionId
    ) {
      const sender = input.sender;
      if (
        batch?.some(
          (message) =>
            message.source !== 'agent' ||
            !isAgentMessageSender(message.sender) ||
            message.sender.sessionId !== sender.sessionId ||
            message.sender.agentId !== sender.agentId,
        )
      )
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'Every child input in a batch must come from its registered parent.',
        );
      await this.port.prepareIdentity(record);
      const task = await recordBatch(
        this.port.admitChild(record, input.sender, input.inputId, text),
      );
      await this.port.prepare(task);
      this.port.assertChild(record.id, task.id, input.sender.sessionId);
      return;
    }
    const taskWork = this.port.temporaryBinding(record.id);
    if (taskWork) {
      let task = this.port.assertTemporary(record.id, taskWork.taskId, taskWork.parentTaskId);
      await this.port.prepareIdentity(record);
      task = this.port.assertTemporary(record.id, taskWork.taskId, taskWork.parentTaskId);
      await recordBatch(task);
      await this.port.prepare(task);
      this.port.assertTemporary(record.id, taskWork.taskId, taskWork.parentTaskId);
      return;
    }
    // A restored conversation can reach this callback through queued or
    // Host input without the full restore command. Resolve its current
    // authoritative Store before comparing it with persisted task ownership.
    await this.port.prepareIdentity(record);
    // A WR session is task-scoped by Main's active Harness handoff. Do not
    // create a parallel legacy Agent Runtime task for this execution.
    if (this.port.isHostWork(record.id)) {
      const task = this.harness.currentTask(record.id);
      if (task) await this.port.prepare(await recordBatch(task));
      return;
    }
    const task = await recordBatch(
      input?.source === 'agent' && isAgentMessageSender(input.sender)
        ? batch
          ? this.port.admitAgentBatch(record, batch)
          : this.port.admitAgent(record, input.sender)
        : this.harness.beforePrompt(this.port.binding(record), text),
    );
    await this.port.prepare(task);
  };
}
