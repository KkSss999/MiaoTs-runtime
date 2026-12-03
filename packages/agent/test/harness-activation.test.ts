import { expect, it, vi } from './vitest-compat';
import { HarnessCoordinator } from '../src/harness/coordinator';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';

it('advances task activation without decrypting all prior tasks again and recovers the counter after restart', () => {
  const store = new InMemoryHarnessStore();
  const binding = { workspaceId: 'ws', sessionId: 'session', agentId: 'agent', storeId: null };
  const coordinator = new HarnessCoordinator(store);
  const first = coordinator.prepare(binding, { title: 'first', origin: 'owner' });
  const list = vi.spyOn(store, 'list');
  const second = coordinator.prepare(binding, { title: 'second', origin: 'owner' });
  expect(second.checkpoint.harnessActivation).toBe(Number(first.checkpoint.harnessActivation) + 1);
  expect(list.mock.calls.filter(([kind]) => kind === 'task')).toHaveLength(0);
  const restarted = new HarnessCoordinator(store);
  const third = restarted.prepare(binding, { title: 'third', origin: 'owner' });
  expect(third.checkpoint.harnessActivation).toBe(Number(second.checkpoint.harnessActivation) + 1);
  expect(list.mock.calls.some(([kind]) => kind === 'task')).toBe(true);
});
