import { describe, expect, it } from './vitest-compat';
import { AgentRuntime } from '../src/runtime/agent-runtime';

function setup() {
  const runtime = new AgentRuntime({ faux: true, env: {} });
  const task = runtime.harness.prepare(
    { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session', storeId: null },
    { id: 'task', title: 'Host work', origin: 'owner' },
  );
  return { runtime, task, port: runtime.executionLifecyclePorts() };
}

describe('Host execution lifecycle ports', () => {
  it('requires the current execution identity before settlement and returns detached snapshots', async () => {
    const { runtime, task, port } = setup();
    try {
      port.tasks.attachExecution(task.id, 'execution-1', 'running');
      expect(() => port.tasks.attachExecution(task.id, 'execution-2', 'running')).toThrow(
        /has not settled/,
      );
      const snapshot = port.harness.currentTask(task.sessionId)!;
      snapshot.checkpoint.neutralExecutionId = 'forged';
      port.tasks.finishExecution(task.id, 'failed', null, 'stale');
      port.tasks.finishExecution(task.id, 'failed', null);
      expect(port.harness.currentTask(task.sessionId)).toMatchObject({
        status: 'running',
        checkpoint: { neutralExecutionId: 'execution-1' },
      });
      port.tasks.finishExecution(task.id, 'succeeded', null, 'execution-1');
      expect(port.harness.currentTask(task.sessionId)?.status).toBe('succeeded');
      expect(() => port.tasks.attachExecution(task.id, 'execution-2', 'running')).toThrow(
        /settled Task/,
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps interrupted work blocked from a new attempt and permits the owning attempt to resume', async () => {
    const { runtime, task, port } = setup();
    try {
      port.tasks.attachExecution(task.id, 'execution-1', 'running');
      port.tasks.finishExecution(
        task.id,
        'interrupted',
        { code: 'UNKNOWN', message: 'Receipt lost' },
        'execution-1',
      );
      expect(port.harness.currentTask(task.sessionId)?.status).toBe('interrupted');
      expect(() => port.tasks.attachExecution(task.id, 'execution-2', 'running')).toThrow(
        /interrupted/,
      );
      expect(() => port.tasks.attachExecution(task.id, 'execution-1', 'running')).toThrow(
        /interrupted/,
      );
      const revision = port.harness.currentTask(task.sessionId)!.revision;
      expect(() =>
        port.tasks.resumeInterruptedExecution(task.id, 'execution-1', revision - 1),
      ).toThrow(/revision/);
      port.tasks.resumeInterruptedExecution(task.id, 'execution-1', revision);
      expect(port.harness.currentTask(task.sessionId)?.status).toBe('running');
    } finally {
      await runtime.dispose();
    }
  });
});
