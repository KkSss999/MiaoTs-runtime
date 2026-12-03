import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from './vitest-compat';
import type { SqliteDatabase } from '../src/foundation/contracts';
import { storageVersion } from '../src/foundation/storage';
import { AgentRegistry, AGENT_REGISTRY_SCHEMA_DDL } from '../src/sessions/sqlite-agent-registry';
import { MemoryAgentRegistry } from '../src/sessions/memory-agent-registry';
import { MemoryAgentSessionStore } from '../src/sessions/session-store';
import { SqliteAgentSessionStore } from '../src/sessions/sqlite-session-store';

function sqlite() {
  return new DatabaseSync(':memory:') as unknown as SqliteDatabase;
}

it.each(['memory', 'sqlite'] as const)(
  'supports unbound identities and opaque bindings with the %s repository',
  async (backend) => {
    const db = backend === 'sqlite' ? sqlite() : undefined;
    try {
      const repository = db ? new AgentRegistry(db) : new MemoryAgentRegistry();
      const manager = await repository.ensureManager('workspace', 'Host manager');
      expect((await repository.ensureManager('workspace')).id).toBe(manager.id);
      const unbound = repository.create({
        workspaceId: 'workspace',
        parentAgentId: manager.id,
        name: 'Worker',
      });
      expect(unbound.bindingId).toBeNull();
      const bound = repository.create({
        workspaceId: 'workspace',
        parentAgentId: manager.id,
        name: 'Worker 2',
        bindingId: 'opaque-reference',
      });
      expect(bound.bindingId).toBe('opaque-reference');
      expect(repository.rename(bound.id, 'Changed').name).toBe('Changed');
      expect(() =>
        repository.create({ workspaceId: 'other', parentAgentId: manager.id, name: 'Invalid' }),
      ).toThrow(/same workspace/);
      expect(() =>
        repository.create({
          workspaceId: 'workspace',
          parentAgentId: manager.id,
          name: 'Duplicate',
          bindingId: 'opaque-reference',
        }),
      ).toThrow();
      expect(() => repository.remove(manager.id)).toThrow(/child identities/);
      expect(repository.remove(bound.id)).toEqual({ agentId: bound.id, sessionIds: [] });
      expect(await repository.get(bound.id)).toBeUndefined();
      expect('createStore' in repository).toBe(false);
    } finally {
      db?.close();
    }
  },
);

it.each(['memory', 'sqlite'] as const)(
  'removes the identity and its sessions while preserving other identities with %s',
  async (backend) => {
    const db = backend === 'sqlite' ? sqlite() : undefined;
    try {
      const sessions = db
        ? new SqliteAgentSessionStore(db, Buffer.alloc(32, 7))
        : new MemoryAgentSessionStore();
      const repository = db ? new AgentRegistry(db) : new MemoryAgentRegistry(sessions);
      const manager = await repository.ensureManager('workspace');
      const worker = repository.create({
        workspaceId: 'workspace',
        parentAgentId: manager.id,
        name: 'Worker',
      });
      await sessions.save({
        id: 'session',
        agentId: worker.id,
        workspaceId: 'workspace',
        model: { providerId: 'test', modelId: 'test' },
        createdAt: 1,
        updatedAt: 1,
      });
      await sessions.saveTranscript({ sessionId: 'session', messages: [], updatedAt: 1 });
      expect(repository.remove(worker.id)).toEqual({ agentId: worker.id, sessionIds: ['session'] });
      expect(await sessions.load('session')).toBeUndefined();
      expect(await sessions.loadTranscript('session')).toBeUndefined();
      expect(await repository.get(manager.id)).toBeDefined();
    } finally {
      db?.close();
    }
  },
);

it('rolls back owned-session cleanup when identity deletion fails', async () => {
  const db = sqlite();
  try {
    const sessions = new SqliteAgentSessionStore(db, Buffer.alloc(32, 7));
    const repository = new AgentRegistry(db);
    const manager = await repository.ensureManager('workspace');
    const worker = repository.create({
      workspaceId: 'workspace',
      parentAgentId: manager.id,
      name: 'Worker',
    });
    await sessions.save({
      id: 'preserved-session',
      agentId: worker.id,
      workspaceId: 'workspace',
      model: { providerId: 'test', modelId: 'test' },
      createdAt: 1,
      updatedAt: 1,
    });
    await sessions.saveTranscript({ sessionId: 'preserved-session', messages: [], updatedAt: 1 });
    db.exec(
      "CREATE TRIGGER refuse_identity_delete BEFORE DELETE ON agents BEGIN SELECT RAISE(ABORT, 'delete refused'); END",
    );
    expect(() => repository.remove(worker.id)).toThrow('delete refused');
    expect(await repository.get(worker.id)).toBeDefined();
    expect(await sessions.load('preserved-session')).toBeDefined();
    expect(await sessions.loadTranscript('preserved-session')).toBeDefined();
  } finally {
    db.close();
  }
});

describe('identity schema compatibility', () => {
  it('adds the compatibility binding column without replacing identities', async () => {
    const db = sqlite();
    try {
      db.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL,
        parent_agent_id TEXT, name TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        INSERT INTO agents VALUES ('old-manager', 'workspace', 'manager', NULL, 'Existing', 'active', 1, 1);`);
      const repository = new AgentRegistry(db);
      expect(await repository.get('old-manager')).toMatchObject({
        id: 'old-manager',
        name: 'Existing',
        bindingId: null,
      });
      expect(storageVersion(db, 'agent-registry')).toBe(3);
      expect((await repository.ensureManager('workspace')).id).toBe('old-manager');
    } finally {
      db.close();
    }
  });
  it.each([false, true])(
    'creates the binding index when adopting or reopening schema v1 (ledger=%s)',
    (ledger) => {
      const db = sqlite();
      try {
        db.exec(AGENT_REGISTRY_SCHEMA_DDL);
        if (ledger)
          db.exec(
            "CREATE TABLE schema_migrations (scope TEXT, version INTEGER, name TEXT, applied_at INTEGER, adopted INTEGER, PRIMARY KEY(scope, version)); INSERT INTO schema_migrations VALUES ('agent-registry', 1, 'store-agent-identities', 1, 1)",
          );
        new AgentRegistry(db);
        expect(storageVersion(db, 'agent-registry')).toBe(3);
        expect(
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='index' AND name='agents_one_per_store'",
            )
            .get(),
        ).toBeDefined();
      } finally {
        db.close();
      }
    },
  );
  it('refuses duplicate historical bindings without deleting or rewriting either identity', () => {
    const db = sqlite();
    try {
      db.exec(AGENT_REGISTRY_SCHEMA_DDL);
      db.exec(
        "INSERT INTO agents VALUES ('one','workspace','worker',NULL,'binding','One','active',1,1), ('two','workspace','worker',NULL,'binding','Two','active',1,1)",
      );
      expect(() => new AgentRegistry(db)).toThrow();
      expect(
        (db.prepare('SELECT id FROM agents ORDER BY id').all() as Array<{ id: string }>).map(
          (row) => row.id,
        ),
      ).toEqual(['one', 'two']);
      expect(storageVersion(db, 'agent-registry')).toBe(1);
    } finally {
      db.close();
    }
  });
});

it.each(['memory', 'sqlite'] as const)(
  'binds an existing identity once with CAS in %s',
  async (backend) => {
    const db = backend === 'sqlite' ? sqlite() : undefined;
    try {
      const repository = db ? new AgentRegistry(db) : new MemoryAgentRegistry();
      const manager = await repository.ensureManager('ws');
      const first = repository.create({
        workspaceId: 'ws',
        parentAgentId: manager.id,
        name: 'First',
      });
      const other = repository.create({
        workspaceId: 'ws',
        parentAgentId: manager.id,
        name: 'Other',
      });
      expect(() => repository.bind(first.id, 'store-a', first.revision + 1)).toThrow(
        'AGENT_IDENTITY_REVISION_CONFLICT',
      );
      expect(repository.bind(first.id, 'store-a', first.revision)).toMatchObject({
        id: first.id,
        bindingId: 'store-a',
        revision: first.revision + 1,
      });
      expect(() => repository.bind(first.id, 'store-b', first.revision + 1)).toThrow();
      expect(() => repository.bind(other.id, 'store-a', other.revision)).toThrow();
      expect(() => repository.bind(manager.id, 'store-b', manager.revision)).toThrow();
      expect(await repository.get(first.id)).toMatchObject({ bindingId: 'store-a' });
    } finally {
      db?.close();
    }
  },
);
