import {
  VersionUseSchema,
  HarnessRecordSchema,
  type HarnessRecord,
  type HarnessRecordKind,
} from '../foundation/contracts/index';
import { HarnessConflictError, type HarnessRecordFilter, type HarnessStore } from './store';

type RecordOf<K extends HarnessRecordKind> = Extract<HarnessRecord, { kind: K }>;

/** In-memory implementation used by tests and hosts that do not need durability. */
export class InMemoryHarnessStore implements HarnessStore {
  readonly durable = false;
  private records = new Map<string, HarnessRecord>();

  get<K extends HarnessRecordKind>(kind: K, id: string): RecordOf<K> | null {
    const record = this.records.get(key(kind, id));
    return record ? (cloneRecord(record) as RecordOf<K>) : null;
  }

  list<K extends HarnessRecordKind>(kind: K, filter: HarnessRecordFilter = {}): RecordOf<K>[] {
    const limit = boundedLimit(filter.limit);
    return [...this.records.values()]
      .filter((record) => record.kind === kind && matches(record, filter))
      .filter(
        (record) =>
          !filter.journalTypes ||
          (record.kind === 'journal' && filter.journalTypes.includes(record.type)),
      )
      .filter((record) => {
        if (!filter.versionUseKey) return true;
        if (record.kind !== 'journal' || record.type !== 'version-use') return false;
        const use = VersionUseSchema.parse(record.data.use),
          key = filter.versionUseKey;
        return (
          use.domain === key.domain &&
          use.targetId === key.targetId &&
          use.version.versionId === key.version.versionId &&
          use.version.contentHash === key.version.contentHash
        );
      })
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .slice(boundedOffset(filter.offset), boundedOffset(filter.offset) + limit)
      .map((record) => cloneRecord(record) as RecordOf<K>);
  }

  put(record: HarnessRecord, expectedRevision?: number | null): void {
    const validated = cloneRecord(record);
    const recordKey = key(validated.kind, validated.id);
    const existing = this.records.get(recordKey);

    if (validated.kind === 'journal' && existing) {
      if (sameRecord(existing, validated)) return;
      throw new HarnessConflictError();
    }
    if (expectedRevision === null) {
      if (existing) throw new HarnessConflictError();
    } else if (typeof expectedRevision === 'number') {
      if (!existing || existing.revision !== expectedRevision) throw new HarnessConflictError();
    }
    this.records.set(recordKey, validated);
  }

  remove(kind: HarnessRecordKind, id: string): void {
    if (kind === 'journal' && this.records.has(key(kind, id))) throw new HarnessConflictError();
    this.records.delete(key(kind, id));
  }

  purge(scope: { sessionIds: readonly string[]; taskIds: readonly string[] }): void {
    const sessions = new Set(scope.sessionIds),
      tasks = new Set(scope.taskIds);
    for (const [recordKey, record] of [...this.records]) {
      const taskId = 'taskId' in record ? record.taskId : record.kind === 'task' ? record.id : null;
      if (
        sessions.has(record.sessionId) ||
        (taskId !== null && taskId !== undefined && tasks.has(taskId))
      )
        this.records.delete(recordKey);
    }
  }

  transaction<T>(run: () => T): T {
    const before = cloneMap(this.records);
    try {
      return run();
    } catch (error) {
      this.records = before;
      throw error;
    }
  }
}

function cloneRecord(record: HarnessRecord): HarnessRecord {
  const serialized = JSON.stringify(HarnessRecordSchema.parse(record));
  if (serialized === undefined) throw new TypeError('Harness record must be JSON serializable.');
  return HarnessRecordSchema.parse(JSON.parse(serialized));
}

function cloneMap(records: Map<string, HarnessRecord>): Map<string, HarnessRecord> {
  return new Map([...records].map(([recordKey, record]) => [recordKey, cloneRecord(record)]));
}

function key(kind: HarnessRecordKind, id: string): string {
  return `${kind}\0${id}`;
}

function matches(record: HarnessRecord, filter: HarnessRecordFilter): boolean {
  if (filter.workspaceId !== undefined && record.workspaceId !== filter.workspaceId) return false;
  if (filter.agentId !== undefined && record.agentId !== filter.agentId) return false;
  if (filter.sessionId !== undefined && record.sessionId !== filter.sessionId) return false;
  if (filter.status !== undefined && (!('status' in record) || record.status !== filter.status))
    return false;
  if (
    filter.taskId !== undefined &&
    (record.kind === 'task'
      ? record.id !== filter.taskId
      : !('taskId' in record) || record.taskId !== filter.taskId)
  )
    return false;
  if (
    filter.parentTaskId !== undefined &&
    (record.kind !== 'task' || record.parentTaskId !== filter.parentTaskId)
  )
    return false;
  return true;
}

function boundedLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 100;
  return Math.max(1, Math.min(500, Math.trunc(limit)));
}

function boundedOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(offset)));
}

function sameRecord(left: HarnessRecord, right: HarnessRecord): boolean {
  return stableJson(left) === stableJson(right);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([name, item]) => `${JSON.stringify(name)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
