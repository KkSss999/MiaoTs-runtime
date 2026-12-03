import { expect, it, vi } from './vitest-compat';
import { AgentMessages, type MessagePort } from '../src/runtime/agent-messages';
import type {
  AgentMessageSender,
  HarnessTask,
  MiaoAgentSession,
} from '../src/foundation/contracts';

it('admits a child report to its exact parent task while a nonblocking question is pending', () => {
  const parent = {
    id: 'parent-task',
    status: 'waiting_owner',
    sessionId: 'parent-session',
    workspaceId: 'workspace',
    agentId: 'parent',
    checkpoint: {},
  } as HarnessTask;
  const childTask = { id: 'child-task', parentTaskId: parent.id } as HarnessTask;
  const sender: AgentMessageSender = {
    role: 'temporary',
    agentId: 'child',
    sessionId: 'child-session',
    taskId: childTask.id,
    label: 'Child',
  };
  const record = {
    id: parent.sessionId,
    workspaceId: parent.workspaceId,
    agentId: parent.agentId,
  } as MiaoAgentSession;
  const resumeTask = vi.fn(() => parent);
  const prepare = vi.fn(() => {
    throw new Error('unexpected delivery task');
  });
  const port = {
    childWork: { parent: () => null },
    currentTask: () => parent,
    getTask: (id: string) => (id === childTask.id ? childTask : id === parent.id ? parent : null),
    hasNonblockingQuestion: () => true,
    resumeTask,
    prepare,
  } as unknown as MessagePort;
  const messages = new AgentMessages(port);
  expect(messages.admitMessage(record, sender)).toBe(parent);
  expect(resumeTask).toHaveBeenCalledWith(parent.id);
  expect(prepare).not.toHaveBeenCalled();
});
