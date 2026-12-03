import { runStorageMigrations, tableExists, legacyColumns } from '../foundation/storage/index';
import {
  VersionUseSchema,
  VersionUseOwnerSchema,
  HarnessRecordSchema,
  type HarnessRecord,
  type HarnessRecordKind,
  type SqliteDatabase,
} from '../foundation/contracts/index';
import { AgentStorageCipher } from '../storage/storage-cipher';
import {
  HarnessConflictError,
  HarnessStorageMigrationError,
  type HarnessRecordFilter,
  type HarnessStore,
} from './store';

export const HARNESS_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS harness_records (
  kind         TEXT    NOT NULL,
  id           TEXT    NOT NULL,
  workspace_id TEXT    NOT NULL,
  agent_id     TEXT,
  session_id   TEXT    NOT NULL,
  task_id      TEXT,
  parent_task_id TEXT,
  status       TEXT,
  revision     INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  record_json  BLOB    NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS idx_harness_records_workspace_kind_created
  ON harness_records(workspace_id, kind, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_harness_records_agent_kind_created
  ON harness_records(agent_id, kind, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_harness_records_session_kind_created
  ON harness_records(session_id, kind, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_harness_records_task_kind_created
  ON harness_records(task_id, kind, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_harness_records_status_kind_updated
  ON harness_records(status, kind, updated_at DESC, id);
`;

export const HARNESS_PARENT_TASK_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_harness_records_parent_task_created
  ON harness_records(parent_task_id, created_at DESC, id);
`;

interface HarnessRow {
  kind: HarnessRecordKind;
  id: string;
  workspace_id: string;
  agent_id: string | null;
  session_id: string;
  task_id: string | null;
  parent_task_id: string | null;
  status: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
  record_json: Uint8Array;
}

interface TransactionState {
  depth: number;
  savepointId: number;
}

// Store instances over the same injected connection share nested-savepoint state.
const transactionStates = new WeakMap<SqliteDatabase, TransactionState>();

type RecordOf<K extends HarnessRecordKind> = Extract<HarnessRecord, { kind: K }>;

/** SQLite-backed harness records. Sensitive payloads are encrypted as one authenticated blob. */
export class SqliteHarnessStore implements HarnessStore {
  readonly durable = true;
  private readonly cipher: AgentStorageCipher;

  constructor(
    private readonly db: SqliteDatabase,
    storageKey: Uint8Array,
  ) {
    this.cipher = new AgentStorageCipher(storageKey);
    try {
      runStorageMigrations(db, {
        scope: 'harness',
        adoptLegacy: (db) => {
          if (!tableExists(db, 'harness_records')) return 0;
          const columns = legacyColumns(db, 'harness_records');
          const required = [
            'kind',
            'id',
            'workspace_id',
            'agent_id',
            'session_id',
            'task_id',
            'status',
            'revision',
            'created_at',
            'updated_at',
            'record_json',
          ];
          if (required.some((name) => !columns.includes(name)))
            throw new Error('harness_records has an incompatible schema.');
          return columns.includes('parent_task_id') ? 2 : 1;
        },
        migrations: [
          {
            version: 1,
            name: 'harness-records',
            up: (db) => db.exec(HARNESS_SCHEMA_DDL.replace('  parent_task_id TEXT,', '')),
          },
          {
            version: 2,
            name: 'parent-task',
            up: (db) => db.exec('ALTER TABLE harness_records ADD COLUMN parent_task_id TEXT'),
          },
          {
            version: 3,
            name: 'parent-task-index',
            up: (db) => db.exec(HARNESS_PARENT_TASK_INDEX_DDL),
          },
          {
            version: 4,
            name: 'version-use-index',
            up: (db) => {
              db.exec(
                `CREATE TABLE harness_version_uses (workspace_id TEXT NOT NULL, domain TEXT NOT NULL, target_id TEXT NOT NULL, version_id TEXT NOT NULL, content_hash TEXT NOT NULL, journal_id TEXT NOT NULL, PRIMARY KEY(workspace_id,domain,target_id,version_id,content_hash,journal_id));`,
              );
              // One bounded scan during migration; normal reads decrypt matching uses only.
              let after = '';
              for (;;) {
                const rows = db
                  .prepare(
                    "SELECT * FROM harness_records WHERE kind='journal' AND id>? ORDER BY id LIMIT 500",
                  )
                  .all(after) as HarnessRow[];
                for (const row of rows) this.indexVersionUse(this.decode(row));
                if (rows.length < 500) break;
                after = rows[rows.length - 1]!.id;
              }
            },
          },
          {
            version: 5,
            name: 'journal-type-index',
            up: (db) => {
              // Session kinds (routine work, business work, research...) are looked up on every command. Without
              // this index each lookup decrypted and validated the whole journal, which is the history of the app.
              db.exec(
                `CREATE TABLE harness_journal_types (journal_id TEXT PRIMARY KEY, type TEXT NOT NULL)`,
              );
              db.exec(
                'CREATE INDEX idx_harness_journal_types_type ON harness_journal_types(type, journal_id)',
              );
              let after = '';
              for (;;) {
                const rows = db
                  .prepare(
                    "SELECT * FROM harness_records WHERE kind='journal' AND id>? ORDER BY id LIMIT 500",
                  )
                  .all(after) as HarnessRow[];
                for (const row of rows) this.indexJournalType(this.decode(row));
                if (rows.length < 500) break;
                after = rows[rows.length - 1]!.id;
              }
            },
          },
        ],
      });
    } catch (error) {
      throw new HarnessStorageMigrationError(error);
    }
  }

  get<K extends HarnessRecordKind>(kind: K, id: string): RecordOf<K> | null {
    const row = this.db
      .prepare('SELECT * FROM harness_records WHERE kind = ? AND id = ?')
      .get(kind, id) as HarnessRow | undefined;
    return row ? (this.decode(row) as RecordOf<K>) : null;
  }

  list<K extends HarnessRecordKind>(kind: K, filter: HarnessRecordFilter = {}): RecordOf<K>[] {
    const where = ['kind = ?'];
    const params: unknown[] = [kind];
    if (filter.workspaceId !== undefined) {
      where.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.agentId !== undefined) {
      where.push(filter.agentId === null ? 'agent_id IS NULL' : 'agent_id = ?');
      if (filter.agentId !== null) params.push(filter.agentId);
    }
    if (filter.sessionId !== undefined) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.taskId !== undefined) {
      where.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.parentTaskId !== undefined) {
      where.push('parent_task_id = ?');
      params.push(filter.parentTaskId);
    }
    if (filter.status !== undefined) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.journalTypes) {
      if (filter.journalTypes.length === 0) return [];
      where.push(
        `id IN (SELECT journal_id FROM harness_journal_types WHERE type IN (${filter.journalTypes.map(() => '?').join(',')}))`,
      );
      params.push(...filter.journalTypes);
    }
    if (filter.versionUseKey) {
      const key = filter.versionUseKey;
      where.push(
        'id IN (SELECT journal_id FROM harness_version_uses WHERE workspace_id=? AND domain=? AND target_id=? AND version_id=? AND content_hash=?)',
      );
      params.push(
        filter.workspaceId,
        key.domain,
        key.targetId,
        key.version.versionId,
        key.version.contentHash,
      );
    }
    const limit = boundedLimit(filter.limit);
    const offset = boundedOffset(filter.offset);
    const rows = this.db
      .prepare(
        `SELECT * FROM harness_records WHERE ${where.join(' AND ')} ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as HarnessRow[];
    return rows.map((row) => this.decode(row) as RecordOf<K>);
  }

  put(record: HarnessRecord, expectedRevision?: number | null): void {
    const validated = validateRecord(record);
    this.transaction(() => {
      const existingRow = this.db
        .prepare('SELECT * FROM harness_records WHERE kind = ? AND id = ?')
        .get(validated.kind, validated.id) as HarnessRow | undefined;
      const existing = existingRow ? this.decode(existingRow) : undefined;
      if (validated.kind === 'journal' && existing) {
        if (sameRecord(existing, validated)) return;
        throw new HarnessConflictError();
      }

      if (expectedRevision === null) {
        if (existing) throw new HarnessConflictError();
        this.insert(validated);
        return;
      }
      if (typeof expectedRevision === 'number') {
        if (!existing || existing.revision !== expectedRevision) throw new HarnessConflictError();
        const changed = this.db
          .prepare(`
          UPDATE harness_records SET workspace_id = ?, agent_id = ?, session_id = ?, task_id = ?, parent_task_id = ?,
            status = ?, revision = ?, created_at = ?, updated_at = ?, record_json = ?
          WHERE kind = ? AND id = ? AND revision = ?
        `)
          .run(
            validated.workspaceId,
            validated.agentId,
            validated.sessionId,
            taskIdOf(validated),
            parentTaskIdOf(validated),
            statusOf(validated),
            validated.revision,
            validated.createdAt,
            validated.updatedAt,
            this.encode(validated),
            validated.kind,
            validated.id,
            expectedRevision,
          );
        // The JSON column is an encrypted BLOB, so CAS is completed with a guarded row update
        // using the revision decoded above while the write transaction holds the lock.
        if (changed.changes === 0) throw new HarnessConflictError();
        return;
      }

      if (!existing) this.insert(validated);
      else this.update(validated);
    });
  }

  remove(kind: HarnessRecordKind, id: string): void {
    if (kind === 'journal' && this.get('journal', id)) throw new HarnessConflictError();
    this.db.prepare('DELETE FROM harness_records WHERE kind = ? AND id = ?').run(kind, id);
  }

  purge(scope: { sessionIds: readonly string[]; taskIds: readonly string[] }): void {
    const chunks = <T>(values: readonly T[]) =>
      Array.from({ length: Math.ceil(values.length / 400) }, (_, index) =>
        values.slice(index * 400, index * 400 + 400),
      );
    this.transaction(() => {
      const erase = (column: 'session_id' | 'task_id', values: readonly string[]) => {
        for (const part of chunks(values)) {
          const marks = part.map(() => '?').join(',');
          const journal = `SELECT id FROM harness_records WHERE kind = 'journal' AND ${column} IN (${marks})`;
          this.db
            .prepare(`DELETE FROM harness_version_uses WHERE journal_id IN (${journal})`)
            .run(...part);
          this.db
            .prepare(`DELETE FROM harness_journal_types WHERE journal_id IN (${journal})`)
            .run(...part);
          this.db.prepare(`DELETE FROM harness_records WHERE ${column} IN (${marks})`).run(...part);
        }
      };
      erase('session_id', scope.sessionIds);
      erase('task_id', scope.taskIds);
    });
  }

  transaction<T>(run: () => T): T {
    const state = transactionStates.get(this.db);
    if (state) {
      const name = `harness_sp_${++state.savepointId}`;
      this.db.exec(`SAVEPOINT ${name}`);
      state.depth++;
      try {
        const result = run();
        this.db.exec(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
          this.db.exec(`RELEASE SAVEPOINT ${name}`);
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'Harness transaction and savepoint rollback failed.',
          );
        }
        throw error;
      } finally {
        state.depth--;
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    const owned: TransactionState = { depth: 1, savepointId: 0 };
    transactionStates.set(this.db, owned);
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'Harness transaction and rollback failed.',
        );
      }
      throw error;
    } finally {
      transactionStates.delete(this.db);
    }
  }

  private indexJournalType(record: HarnessRecord): void {
    if (record.kind !== 'journal') return;
    this.db
      .prepare('INSERT OR IGNORE INTO harness_journal_types(journal_id, type) VALUES (?, ?)')
      .run(record.id, record.type);
  }
  private indexVersionUse(record: HarnessRecord): void {
    if (record.kind !== 'journal' || record.type !== 'version-use') return;
    const use = VersionUseSchema.parse(record.data.use);
    VersionUseOwnerSchema.parse(record.data.owner);
    this.db
      .prepare('INSERT INTO harness_version_uses VALUES (?,?,?,?,?,?)')
      .run(
        record.workspaceId,
        use.domain,
        use.targetId,
        use.version.versionId,
        use.version.contentHash,
        record.id,
      );
  }
  private insert(record: HarnessRecord): void {
    this.db
      .prepare(`
      INSERT INTO harness_records (
        kind, id, workspace_id, agent_id, session_id, task_id, parent_task_id, status, revision,
        created_at, updated_at, record_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        record.kind,
        record.id,
        record.workspaceId,
        record.agentId,
        record.sessionId,
        taskIdOf(record),
        parentTaskIdOf(record),
        statusOf(record),
        record.revision,
        record.createdAt,
        record.updatedAt,
        this.encode(record),
      );
    this.indexVersionUse(record);
    this.indexJournalType(record);
  }

  private update(record: HarnessRecord): void {
    this.db
      .prepare(`
      UPDATE harness_records SET workspace_id = ?, agent_id = ?, session_id = ?, task_id = ?, parent_task_id = ?, status = ?,
        revision = ?, created_at = ?, updated_at = ?, record_json = ?
      WHERE kind = ? AND id = ?
    `)
      .run(
        record.workspaceId,
        record.agentId,
        record.sessionId,
        taskIdOf(record),
        parentTaskIdOf(record),
        statusOf(record),
        record.revision,
        record.createdAt,
        record.updatedAt,
        this.encode(record),
        record.kind,
        record.id,
      );
  }

  private encode(record: HarnessRecord): Buffer {
    return this.cipher.encryptBytes(
      Buffer.from(JSON.stringify(record), 'utf8'),
      recordContext(record.kind, record.id),
    );
  }

  private decode(row: HarnessRow): HarnessRecord {
    const json = this.cipher
      .decryptBytes(row.record_json, recordContext(row.kind, row.id))
      .toString('utf8');
    const parsed = JSON.parse(json) as unknown;
    const record = HarnessRecordSchema.parse(parsed);
    if (record.kind !== row.kind || record.id !== row.id)
      throw new Error('Harness record identity does not match its storage key.');
    return record;
  }
}

function validateRecord(record: HarnessRecord): HarnessRecord {
  const parsed = HarnessRecordSchema.parse(record);
  const json = JSON.stringify(parsed);
  if (json === undefined) throw new TypeError('Harness record must be JSON serializable.');
  return HarnessRecordSchema.parse(JSON.parse(json));
}

function recordContext(kind: HarnessRecordKind, id: string): string {
  return `harness:${kind}:${id}:record_json`;
}

function taskIdOf(record: HarnessRecord): string | null {
  return 'taskId' in record ? record.taskId : record.kind === 'task' ? record.id : null;
}

function parentTaskIdOf(record: HarnessRecord): string | null {
  return record.kind === 'task' ? record.parentTaskId : null;
}

function statusOf(record: HarnessRecord): string | null {
  return 'status' in record ? record.status : null;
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
  return JSON.stringify(value) ?? 'undefined';
}
