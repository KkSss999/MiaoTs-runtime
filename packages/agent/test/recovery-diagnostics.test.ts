import { expect, it } from './vitest-compat';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';
import { recoveryOperations } from '../src/harness/diagnostics';

it('returns only scoped operation metadata without private arguments or results', () => {
  const store = new InMemoryHarnessStore();
  const row = {
    kind: 'journal' as const,
    id: 'one',
    revision: 0,
    createdAt: 1,
    updatedAt: 1,
    workspaceId: 'w',
    sessionId: 's',
    agentId: 'a',
    storeId: null,
    taskId: 't',
    executionId: 'e',
    type: 'tool.unknown',
    data: {
      invocationId: 'i',
      toolName: 'write',
      effect: 'unknown',
      arguments: 'secret',
      result: 'private',
    },
  };
  store.put(row);
  store.put({ ...row, id: 'other', workspaceId: 'other', createdAt: 2 });
  expect(recoveryOperations(store, 'w', 't')).toEqual([
    {
      type: 'tool.unknown',
      executionId: 'e',
      invocationId: 'i',
      toolName: 'write',
      effect: 'unknown',
    },
  ]);
});
