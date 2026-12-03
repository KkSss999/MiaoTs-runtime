import type { HarnessRecord, HarnessRecordKind } from '../foundation/contracts/index';

export interface HarnessRecordFilter {
  workspaceId?: string;
  agentId?: string | null;
  sessionId?: string;
  taskId?: string;
  parentTaskId?: string;
  status?: string;
  limit?: number;
  offset?: number;
  versionUseKey?: import('../foundation/contracts/index').VersionUseKey;
  /**
   * Journal records of these types only. Answered from an index, so a lookup such as "which sessions are
   * routine work sessions" decrypts the few matching rows instead of every journal row ever written.
   */
  journalTypes?: readonly string[];
}
/** Existing hosts may inject SQLite; the Runtime does not open files itself. */
export interface HarnessStore {
  readonly durable?: boolean;
  get<K extends HarnessRecordKind>(kind: K, id: string): Extract<HarnessRecord, { kind: K }> | null;
  list<K extends HarnessRecordKind>(
    kind: K,
    filter?: HarnessRecordFilter,
  ): Extract<HarnessRecord, { kind: K }>[];
  /** null requires a fresh id; a number provides optimistic concurrency control. */
  put(record: HarnessRecord, expectedRevision?: number | null): void;
  remove(kind: HarnessRecordKind, id: string): void;
  /**
   * Erase every record bound to these Sessions or Tasks, journals and version-use rows included.
   * Journals are otherwise append-only; this is the one deliberate exception, used only when a
   * whole conversation is deleted at the user's request.
   */
  purge?(scope: { sessionIds: readonly string[]; taskIds: readonly string[] }): void;
  transaction<T>(run: () => T): T;
}

/** Read every matching record in bounded pages while preserving store ordering. */
export function allHarnessRecords<K extends HarnessRecordKind>(
  store: Pick<HarnessStore, 'list'>,
  kind: K,
  filter: Omit<HarnessRecordFilter, 'limit' | 'offset'> = {},
): Extract<HarnessRecord, { kind: K }>[] {
  const pageSize = 500;
  const records: Extract<HarnessRecord, { kind: K }>[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = store.list(kind, { ...filter, limit: pageSize, offset });
    records.push(...page);
    if (page.length < pageSize) return records;
  }
}
export class HarnessConflictError extends Error {
  constructor() {
    super('Harness record changed or already exists.');
    this.name = 'HarnessConflictError';
  }
}
export class HarnessStorageMigrationError extends Error {
  constructor(cause: unknown) {
    super(
      `HARNESS_STORAGE_MIGRATION_FAILED: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'HarnessStorageMigrationError';
  }
}
