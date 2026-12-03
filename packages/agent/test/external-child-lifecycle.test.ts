import { describe, expect, it } from './vitest-compat';
import { HarnessCoordinator } from '../src/harness/coordinator';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';

function fixture() {
  const store = new InMemoryHarnessStore(),
    harness = new HarnessCoordinator(store);
  harness.setExternalExecutionOwnership(true);
  const task = harness.prepare(
    { workspaceId: 'ws', sessionId: 'child', agentId: 'agent', storeId: 'store' },
    { id: 'runtime-child', title: 'Read page', origin: 'owner', checkpoint: { childWork: true } },
  );
  return { store, harness, task };
}
describe('Main-owned child execution lifecycle', () => {
  it('persists running and final report on the same queryable Task', () => {
    const { store, harness, task } = fixture();
    harness.startExternalTask(task.id, 'execution-1');
    expect(store.get('task', task.id)?.status).toBe('running');
    harness.checkpoint(task.id, { lastAssistantText: 'Actual saved child result' });
    harness.settleExternalTask(task.id, 'execution-1', 'succeeded');
    expect(store.get('task', task.id)).toMatchObject({
      status: 'succeeded',
      result: 'Actual saved child result',
    });
  });
  it('keeps a child question waiting and ignores an obsolete attempt after resuming', () => {
    const { store, harness, task } = fixture();
    harness.startExternalTask(task.id, 'execution-1');
    harness.checkpoint(task.id, { awaitingParent: { requestId: 'question' } });
    harness.settleExternalTask(task.id, 'execution-1', 'succeeded');
    expect(store.get('task', task.id)?.status).toBe('waiting_owner');
    harness.checkpoint(task.id, { awaitingParent: null });
    harness.resumeTask(task.id);
    harness.startExternalTask(task.id, 'execution-2');
    harness.settleExternalTask(task.id, 'execution-1', 'cancelled');
    expect(store.get('task', task.id)?.status).toBe('running');
    harness.settleExternalTask(task.id, 'execution-2', 'interrupted', {
      code: 'EFFECT_UNKNOWN',
      message: 'Unconfirmed effect',
    });
    expect(store.get('task', task.id)).toMatchObject({
      status: 'interrupted',
      failure: { code: 'UNKNOWN' },
    });
  });
});
