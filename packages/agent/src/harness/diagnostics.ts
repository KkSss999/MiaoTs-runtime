import { allHarnessRecords, type HarnessStore } from './store';

/** Read only metadata from the owning journal; never expose arguments or results. */
export function recoveryOperations(store: HarnessStore, workspaceId: string, taskId: string) {
  return allHarnessRecords(store, 'journal', {
    workspaceId,
    taskId,
    journalTypes: [
      'tool.started',
      'tool.unknown',
      'tool.pending',
      'tool.partial',
      'tool.completed',
      'tool.failed',
      'tool.reconciled',
    ],
  })
    .slice(-100)
    .map((row) => ({
      type: row.type,
      executionId: row.executionId ?? null,
      invocationId: typeof row.data.invocationId === 'string' ? row.data.invocationId : null,
      toolName: typeof row.data.toolName === 'string' ? row.data.toolName.slice(0, 100) : null,
      effect: typeof row.data.effect === 'string' ? row.data.effect.slice(0, 30) : null,
    }));
}
