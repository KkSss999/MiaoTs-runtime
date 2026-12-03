import type { RunBinding } from '../contracts/identity';

/** Resources share the Runtime's exact attempt identity; adapters never write Task state. */
export interface ExecutionResourceHost {
  revoke(binding: RunBinding, reason?: string): Promise<void> | void;
  drain(binding: RunBinding): Promise<unknown>;
  release(binding: RunBinding): Promise<unknown>;
}

export interface ExecutionResourceSettlement {
  drained: boolean;
  pendingOperations: number | null;
  unknownOperationIds: readonly string[] | null;
}

const unknown: ExecutionResourceSettlement = {
  drained: false,
  pendingOperations: null,
  unknownOperationIds: null,
};

/** Combine the last report per lease; missing or malformed reports cannot prove settlement. */
export function settleResourceResults(results: readonly unknown[]): ExecutionResourceSettlement {
  const leases = new Map<string, ExecutionResourceSettlement>();
  const unnamed: ExecutionResourceSettlement[] = [];
  for (const value of results) {
    for (const row of Array.isArray(value) ? value : [value]) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        unnamed.push(unknown);
        continue;
      }
      const record = row as Record<string, unknown>;
      const ids = (item: unknown): item is string[] =>
        Array.isArray(item) &&
        item.every((id) => typeof id === 'string' && id.length > 0) &&
        new Set(item).size === item.length;
      let settlement = unknown;
      if (
        typeof record.leaseId === 'string' &&
        record.leaseId.length > 0 &&
        typeof record.released === 'boolean' &&
        ['active', 'revoked', 'released'].includes(String(record.state)) &&
        record.released === (record.state === 'released') &&
        ids(record.pendingOperationIds) &&
        ids(record.unknownOperationIds)
      ) {
        settlement = {
          drained: record.released && record.pendingOperationIds.length === 0,
          pendingOperations: record.pendingOperationIds.length,
          unknownOperationIds: record.unknownOperationIds,
        };
      }
      if (typeof record.leaseId === 'string' && record.leaseId.length > 0)
        leases.set(record.leaseId, settlement);
      else unnamed.push(settlement);
    }
  }
  return combineResourceSettlements([...leases.values(), ...unnamed]);
}

/** Different Hosts may reuse identifiers, so their independent reports must not overwrite each other. */
export function combineResourceSettlements(
  reports: readonly ExecutionResourceSettlement[],
): ExecutionResourceSettlement {
  const unknownIds = reports.flatMap((report) => report.unknownOperationIds ?? []);
  return {
    drained: reports.every((report) => report.drained),
    pendingOperations: reports.some((report) => report.pendingOperations === null)
      ? null
      : reports.reduce((sum, report) => sum + (report.pendingOperations ?? 0), 0),
    unknownOperationIds:
      reports.some((report) => report.unknownOperationIds === null) ||
      new Set(unknownIds).size !== unknownIds.length
        ? null
        : unknownIds,
  };
}
