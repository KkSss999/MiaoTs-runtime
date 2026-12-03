import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from './vitest-compat';
import {
  HarnessRecordSchema,
  type HarnessJournalEntry,
  type HarnessOwnerRequest,
  type HarnessTask,
  type SqliteDatabase,
  type SqliteStatement,
} from '../src/foundation/contracts';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';
import { SqliteHarnessStore } from '../src/harness/sqlite-store';
import {
  allHarnessRecords,
  HarnessConflictError,
  HarnessStorageMigrationError,
} from '../src/harness/store';

const storageKey = Buffer.alloc(32, 17);

function openSqlite(): SqliteDatabase & { close(): void; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  return {
    raw,
    exec: (sql) => raw.exec(sql),
    prepare: (sql): SqliteStatement => {
      const statement = raw.prepare(sql);
      return {
        run: (...params: unknown[]) => {
          const result = statement.run(...(params as never[]));
          return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
        },
        get: (...params: unknown[]) => statement.get(...(params as never[])),
        all: (...params: unknown[]) => statement.all(...(params as never[])),
      };
    },
    close: () => raw.close(),
  };
}

function task(id: string, workspaceId = 'w1', agentId: string | null = 'a1'): HarnessTask {
  return {
    kind: 'task',
    id,
    revision: 0,
    createdAt: 1,
    updatedAt: 1,
    workspaceId,
    sessionId: 's1',
    agentId,
    storeId: null,
    origin: 'owner',
    title: 'private task title',
    parentTaskId: null,
    requestedByAgentId: null,
    legacyRunId: null,
    status: 'queued',
    checkpoint: {},
    result: '',
  };
}

function request(revision = 0, answer: string | null = null): HarnessOwnerRequest {
  return {
    kind: 'owner_request',
    id: 'request-1',
    revision,
    createdAt: 2,
    updatedAt: 2,
    workspaceId: 'w1',
    sessionId: 's1',
    agentId: 'a1',
    storeId: null,
    taskId: 'task-1',
    executionId: 'exec-1',
    toolCallId: 'call-1',
    question: 'private question text',
    options: ['private option'],
    status: answer === null ? 'pending' : 'answered',
    answer,
    answeredAt: answer === null ? null : 3,
    answerChannel: answer === null ? null : 'owner_ui',
    resumeState: 'live',
    checkpointReady: false,
  };
}

function journal(
  data: Record<string, unknown> = { text: 'private journal body' },
): HarnessJournalEntry {
  return {
    kind: 'journal',
    id: 'journal-1',
    revision: 0,
    createdAt: 4,
    updatedAt: 4,
    workspaceId: 'w1',
    sessionId: 's1',
    agentId: 'a1',
    storeId: null,
    taskId: 'task-1',
    executionId: 'exec-1',
    type: 'event',
    data,
  };
}

describe('legacy harness records', () => {
  it('reads a task written by the retired fixed-RPA path as owner-originated instead of failing the whole store', () => {
    const legacy = { ...task('legacy-rpa'), origin: 'rpa' };
    const parsed = HarnessRecordSchema.parse(legacy);
    expect(parsed.kind === 'task' && parsed.origin).toBe('owner');
    // A current task keeps its own origin, and a genuinely unknown origin still fails.
    expect(
      HarnessRecordSchema.parse({ ...task('current-delegated'), origin: 'delegated' }),
    ).toMatchObject({ origin: 'delegated' });
    expect(() =>
      HarnessRecordSchema.parse({ ...task('broken'), origin: 'something-else' }),
    ).toThrow();
  });

  it('reads a retired cancelled delivery as failed instead of failing the store', () => {
    const legacy = {
      kind: 'delivery' as const,
      id: 'delivery-legacy',
      revision: 0,
      createdAt: 1,
      updatedAt: 1,
      workspaceId: 'w1',
      sessionId: 's1',
      agentId: 'a1',
      storeId: null,
      taskId: null,
      reportId: 'r1',
      recipientAgentId: 'a2',
      text: 'report',
      status: 'cancelled',
      attempts: 1,
      error: null,
    };
    expect(HarnessRecordSchema.parse(legacy)).toMatchObject({ kind: 'delivery', status: 'failed' });
  });
});

describe.each([
  ['in-memory', () => new InMemoryHarnessStore()],
  ['sqlite', () => new SqliteHarnessStore(openSqlite(), storageKey)],
] as const)('%s harness store', (_name, makeStore) => {
  it('filters workspace and nullable agent ids without leaking mutable references', () => {
    const store = makeStore();
    store.put(task('task-a'));
    store.put(task('task-b', 'w2', null));
    store.put(task('task-c', 'w1', null));
    store.put({ ...task('child-a', 'w3'), parentTaskId: 'parent-a' }, null);
    store.put({ ...task('child-b', 'w3'), parentTaskId: 'parent-b' }, null);

    expect(store.list('task', { workspaceId: 'w1' }).map((item) => item.id)).toEqual([
      'task-a',
      'task-c',
    ]);
    expect(store.list('task', { workspaceId: 'w1', agentId: null }).map((item) => item.id)).toEqual(
      ['task-c'],
    );
    expect(store.list('task', { workspaceId: 'w2', agentId: null }).map((item) => item.id)).toEqual(
      ['task-b'],
    );
    expect(store.list('task', { parentTaskId: 'parent-a' }).map((item) => item.id)).toEqual([
      'child-a',
    ]);
    const loaded = store.get('task', 'task-a')!;
    loaded.checkpoint.mutated = true;
    expect(store.get('task', 'task-a')?.checkpoint).toEqual({});
    expect(store.list('task', { workspaceId: 'elsewhere' })).toEqual([]);
  });

  it('lists journals by type', () => {
    const store = makeStore();
    store.put({ ...journal(), id: 'j-work', type: 'session.routine-work' }, null);
    store.put({ ...journal(), id: 'j-chat', type: 'event' }, null);
    expect(
      store
        .list('journal', { workspaceId: 'w1', journalTypes: ['session.routine-work'] })
        .map((item) => item.id),
    ).toEqual(['j-work']);
    expect(
      store
        .list('journal', { journalTypes: ['session.routine-work', 'event'] })
        .map((item) => item.id)
        .sort(),
    ).toEqual(['j-chat', 'j-work']);
    expect(store.list('journal', { journalTypes: [] })).toEqual([]);
  });

  it('supports create-only and revision CAS, and preserves an already answered request', () => {
    const store = makeStore();
    store.put(request(), null);
    expect(() => store.put(request(), null)).toThrow(HarnessConflictError);

    const answer1 = { ...request(1, 'first answer'), updatedAt: 3 };
    store.put(answer1, 0);
    expect(() => store.put({ ...request(2, 'late competing answer'), updatedAt: 4 }, 0)).toThrow(
      HarnessConflictError,
    );
    expect(store.get('owner_request', 'request-1')?.answer).toBe('first answer');
  });

  it('keeps journals append-only while allowing exact retries', () => {
    const store = makeStore();
    const entry = journal();
    store.put(entry, null);
    store.put({ ...entry, data: { text: 'private journal body' } }, 0);
    expect(() => store.put({ ...entry, data: { text: 'different' } }, 0)).toThrow(
      HarnessConflictError,
    );
    expect(() => store.remove('journal', entry.id)).toThrow(HarnessConflictError);
    expect(store.get('journal', entry.id)).toEqual(entry);
  });

  it('rolls back nested transaction changes completely', () => {
    const store = makeStore();
    store.put(task('before'));
    expect(() =>
      store.transaction(() => {
        store.put(task('outer'));
        store.transaction(() => {
          store.put(task('inner'));
          throw new Error('rollback');
        });
      }),
    ).toThrow('rollback');
    expect(store.list('task').map((item) => item.id)).toEqual(['before']);
  });

  it('supports stable pagination and scans more than 500 records without truncation', () => {
    const store = makeStore();
    for (let index = 0; index < 1203; index++) {
      store.put(task(`page-${String(index).padStart(4, '0')}`, 'paged-workspace'), null);
    }
    expect(
      store
        .list('task', { workspaceId: 'paged-workspace', limit: 3, offset: 4 })
        .map((item) => item.id),
    ).toEqual(['page-0004', 'page-0005', 'page-0006']);
    const all = allHarnessRecords(store, 'task', { workspaceId: 'paged-workspace' });
    expect(all).toHaveLength(1203);
    expect(all[0].id).toBe('page-0000');
    expect(all.at(-1)?.id).toBe('page-1202');
  });
});

describe('SqliteHarnessStore durability and schema ownership', () => {
  it('reports whether persistence is durable', () => {
    expect(new SqliteHarnessStore(openSqlite(), storageKey).durable).toBe(true);
    expect(new InMemoryHarnessStore().durable).toBe(false);
  });

  it('encrypts the full record, reopens it, and leaves existing schema version and tables intact', () => {
    const db = openSqlite();
    db.exec(`
      PRAGMA user_version = 73;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, keep TEXT);
      CREATE TABLE agent_runs (run_id TEXT PRIMARY KEY, keep TEXT);
      CREATE TABLE memories (id TEXT PRIMARY KEY, keep TEXT);
      INSERT INTO sessions VALUES ('session-old', 'keep-session');
      INSERT INTO agent_runs VALUES ('run-old', 'keep-run');
      INSERT INTO memories VALUES ('memory-old', 'keep-memory');
    `);
    const store = new SqliteHarnessStore(db, storageKey);
    store.put(request(), null);
    store.put(journal(), null);

    const rawRows = db.prepare('SELECT record_json FROM harness_records').all();
    expect(JSON.stringify(rawRows)).not.toContain('private question text');
    expect(JSON.stringify(rawRows)).not.toContain('private option');
    expect(JSON.stringify(rawRows)).not.toContain('private journal body');

    const reopened = new SqliteHarnessStore(db, storageKey);
    expect(reopened.get('owner_request', 'request-1')).toEqual(request());
    expect(reopened.get('journal', 'journal-1')).toEqual(journal());
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(
      73,
    );
    expect(db.prepare("SELECT keep FROM sessions WHERE id = 'session-old'").get()).toEqual({
      keep: 'keep-session',
    });
    expect(db.prepare("SELECT keep FROM agent_runs WHERE run_id = 'run-old'").get()).toEqual({
      keep: 'keep-run',
    });
    expect(db.prepare("SELECT keep FROM memories WHERE id = 'memory-old'").get()).toEqual({
      keep: 'keep-memory',
    });
    db.close();
  });

  it('reports an incompatible pre-existing harness table as a migration error without resetting it', () => {
    const db = openSqlite();
    db.exec(
      "CREATE TABLE harness_records (id TEXT PRIMARY KEY, keep TEXT); INSERT INTO harness_records VALUES ('old', 'preserve');",
    );
    expect(() => new SqliteHarnessStore(db, storageKey)).toThrow(HarnessStorageMigrationError);
    expect(db.prepare('SELECT keep FROM harness_records WHERE id = ?').get('old')).toEqual({
      keep: 'preserve',
    });
    db.close();
  });

  it('adds parent_task_id to the prior harness schema without replacing its rows', () => {
    const db = openSqlite();
    db.exec(`
      CREATE TABLE harness_records (
        kind TEXT NOT NULL, id TEXT NOT NULL, workspace_id TEXT NOT NULL, agent_id TEXT,
        session_id TEXT NOT NULL, task_id TEXT, status TEXT, revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, record_json BLOB NOT NULL,
        PRIMARY KEY (kind, id)
      );
      INSERT INTO harness_records VALUES ('task', 'old-task', 'w1', NULL, 's1', 'old-task', 'queued', 0, 1, 1, x'00');
    `);
    new SqliteHarnessStore(db, storageKey);
    const columns = db.prepare("PRAGMA table_info('harness_records')").all() as Array<{
      name: string;
    }>;
    expect(columns.some((column) => column.name === 'parent_task_id')).toBe(true);
    expect(
      db.prepare('SELECT id, workspace_id FROM harness_records WHERE id = ?').get('old-task'),
    ).toEqual({ id: 'old-task', workspace_id: 'w1' });
    db.close();
  });
});

it('answers a journal type lookup from an index, backfills existing journals, and never decodes unrelated ones', () => {
  const db = openSqlite();
  try {
    let store = new SqliteHarnessStore(db, storageKey);
    store.put({ ...journal(), id: 'work', type: 'session.routine-work' }, null);
    store.put({ ...journal(), id: 'other', type: 'event' }, null);
    db.exec(
      "DROP TABLE harness_journal_types; DELETE FROM schema_migrations WHERE scope='harness' AND version=5",
    );
    store = new SqliteHarnessStore(db, storageKey);
    // An ordinary journal that cannot be decoded must not be touched by a type lookup.
    db.prepare("UPDATE harness_records SET record_json=? WHERE id='other'").run(
      Buffer.from('broken'),
    );
    expect(
      store.list('journal', { journalTypes: ['session.routine-work'] }).map((item) => item.id),
    ).toEqual(['work']);
    store.put({ ...journal(), id: 'later', type: 'session.routine-work' }, null);
    expect(
      store
        .list('journal', { journalTypes: ['session.routine-work'] })
        .map((item) => item.id)
        .sort(),
    ).toEqual(['later', 'work']);
  } finally {
    db.close();
  }
});

it('queries version use through a persistent index, migrates existing journals, and rolls index writes back atomically', async () => {
  const { versionUsers } = await import('../src/harness/version-use-ledger');
  const db = openSqlite();
  try {
    let store = new SqliteHarnessStore(db, storageKey);
    const use = {
      domain: 'operating-protocol',
      targetId: 'plan',
      version: { versionId: 'v1', contentHash: 'a'.repeat(64) },
    };
    const owner = { kind: 'task' as const, id: 'task-1' };
    store.put({ ...journal({ owner, use }), type: 'version-use' }, null);
    store.put({ ...journal(), id: 'unrelated' }, null);
    db.exec(
      "DROP TABLE harness_version_uses; DROP TABLE harness_journal_types; DELETE FROM schema_migrations WHERE scope='harness' AND version>=4",
    );
    store = new SqliteHarnessStore(db, storageKey);
    expect(versionUsers(store, 'w1', use)).toEqual([owner]);
    expect(versionUsers(store, 'other', use)).toEqual([]);
    expect(
      versionUsers(store, 'w1', {
        ...use,
        version: { ...use.version, contentHash: 'f'.repeat(64) },
      }),
    ).toEqual([]);
    // The ordinary journal is unreadable: indexed reverse queries must not decode it.
    db.prepare("UPDATE harness_records SET record_json=? WHERE id='unrelated'").run(
      Buffer.from('broken'),
    );
    expect(versionUsers(store, 'w1', use)).toEqual([owner]);
    const plan = db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT journal_id FROM harness_version_uses WHERE workspace_id=? AND domain=? AND target_id=? AND version_id=? AND content_hash=?',
      )
      .all(
        'w1',
        use.domain,
        use.targetId,
        use.version.versionId,
        use.version.contentHash,
      ) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('SEARCH') && row.detail.includes('INDEX'))).toBe(
      true,
    );
    db.exec(
      "CREATE TRIGGER reject_usage BEFORE INSERT ON harness_version_uses BEGIN SELECT RAISE(ABORT,'index failure'); END",
    );
    expect(() =>
      store.put({ ...journal({ owner, use }), id: 'cannot-save', type: 'version-use' }, null),
    ).toThrow('index failure');
    expect(store.get('journal', 'cannot-save')).toBeNull();
  } finally {
    db.close();
  }
});
