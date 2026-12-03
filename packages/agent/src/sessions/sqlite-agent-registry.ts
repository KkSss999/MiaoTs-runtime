import { runStorageMigrations, legacyColumns, tableExists } from '../foundation/storage/index';
import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../foundation/contracts/index';
import {
  type AgentIdentityRecord,
  type AgentIdentityRepository,
  type AgentIdentityStatus,
  type CreateAgentIdentity,
  requireIdentityName as requireName,
  requireIdentityText as requireText,
} from './agent-identity';

// The existing agent-registry scope remains the single compatibility schema owner.
// stores is retained here only to adopt existing databases; product code owns its rows.
export const AGENT_REGISTRY_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS stores (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  platform     TEXT NOT NULL,
  region       TEXT,
  name         TEXT NOT NULL,
  home_url     TEXT NOT NULL,
  landing_url  TEXT,
  status       TEXT NOT NULL,
  status_detail TEXT,
  onboarding_run_id TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);
CREATE INDEX IF NOT EXISTS stores_workspace ON stores(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS agents (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('manager', 'worker')),
  parent_agent_id  TEXT,
  store_id         TEXT,
  name             TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('active', 'paused')),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  FOREIGN KEY (parent_agent_id) REFERENCES agents(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS agents_one_manager_per_workspace
  ON agents(workspace_id) WHERE kind = 'manager';
CREATE INDEX IF NOT EXISTS agents_workspace_parent
  ON agents(workspace_id, parent_agent_id, created_at);
`;

/**
 * Create the registry tables and bring an older `agents` table up to shape.
 *
 * Idempotent. `store_id` is added here rather than only in the DDL because a
 * database from before Stores already has an `agents` table without it, and the
 * one-Agent-per-Store index can only be created once the column exists.
 */
export function applyAgentRegistrySchema(db: SqliteDatabase): void {
  let agentColumns: string[] = [];
  let storeColumns: string[] = [];
  runStorageMigrations(db, {
    scope: 'agent-registry',
    adoptLegacy: (db) => {
      agentColumns = legacyColumns(db, 'agents');
      storeColumns = legacyColumns(db, 'stores');
      return agentColumns.includes('store_id') &&
        ['landing_url', 'status_detail', 'onboarding_run_id'].every((name) =>
          storeColumns.includes(name),
        )
        ? 1
        : 0;
    },
    migrations: [
      {
        version: 1,
        name: 'store-agent-identities',
        up: (db) => {
          if (agentColumns.length && !agentColumns.includes('store_id'))
            db.exec('ALTER TABLE agents ADD COLUMN store_id TEXT');
          for (const column of ['landing_url', 'status_detail', 'onboarding_run_id'])
            if (storeColumns.length && !storeColumns.includes(column))
              db.exec(`ALTER TABLE stores ADD COLUMN ${column} TEXT`);
          db.exec(AGENT_REGISTRY_SCHEMA_DDL);
          db.exec(
            'CREATE UNIQUE INDEX IF NOT EXISTS agents_one_per_store ON agents(store_id) WHERE store_id IS NOT NULL',
          );
        },
      },
      {
        version: 2,
        name: 'ensure-agent-binding-identity-index',
        up: (db) => {
          db.exec(
            'CREATE UNIQUE INDEX IF NOT EXISTS agents_one_per_store ON agents(store_id) WHERE store_id IS NOT NULL',
          );
        },
      },
      {
        version: 3,
        name: 'identity-revision',
        up: (db) => {
          if (!legacyColumns(db, 'agents').includes('revision'))
            db.exec('ALTER TABLE agents ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
        },
      },
    ],
  });
  // Retired scope remains recorded so storage preflight can reject newer builds.
  // The old key/value memory owner and its data are deliberately removed.
  runStorageMigrations(db, {
    scope: 'agent-memory',
    adoptLegacy: () => 0,
    migrations: [
      { version: 1, name: 'retired-memory-boundary', up: () => {} },
      {
        version: 2,
        name: 'retire-key-value-memories',
        up: (db) => db.exec('DROP TABLE IF EXISTS agent_memories'),
      },
    ],
  });
}

interface AgentRow {
  id: string;
  workspace_id: string;
  kind: 'manager' | 'worker';
  parent_agent_id: string | null;
  store_id: string | null;
  name: string;
  status: AgentIdentityStatus;
  created_at: number;
  updated_at: number;
  revision?: number;
}

/** Generic identities and owned-session cleanup; no Store use cases. */
export class AgentRegistry implements AgentIdentityRepository {
  constructor(private readonly db: SqliteDatabase) {
    applyAgentRegistrySchema(this.db);
  }
  async ensureManager(workspaceId: string, name = 'Miao'): Promise<AgentIdentityRecord> {
    requireText(workspaceId, 'workspaceId');
    const existing = this.managerRow(workspaceId);
    if (existing) return toEntity(existing);
    const timestamp = Date.now();
    const id = newAgentId();
    try {
      this.db
        .prepare(`
        INSERT INTO agents (id, workspace_id, kind, parent_agent_id, store_id, name, status, created_at, updated_at)
        VALUES (?, ?, 'manager', NULL, NULL, ?, 'active', ?, ?)
      `)
        .run(id, workspaceId, requireName(name), timestamp, timestamp);
    } catch (error) {
      // Another caller may have established the workspace manager concurrently.
      const raced = this.managerRow(workspaceId);
      if (!raced) throw error;
      return toEntity(raced);
    }
    return (await this.get(id))!;
  }

  async list(workspaceId: string): Promise<AgentIdentityRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM agents WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as AgentRow[];
    return rows.map(toEntity);
  }

  async get(agentId: string): Promise<AgentIdentityRecord | undefined> {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as
      | AgentRow
      | undefined;
    return row ? toEntity(row) : undefined;
  }

  async setStatus(
    agentId: string,
    status: AgentIdentityStatus,
    expectedRevision?: number,
  ): Promise<AgentIdentityRecord> {
    if (status !== 'active' && status !== 'paused') throw new Error('Invalid Agent status.');
    const previous = this.requireRow(agentId);
    if (expectedRevision !== undefined && (previous.revision ?? 0) !== expectedRevision)
      throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    const changed = this.db
      .prepare(
        'UPDATE agents SET status = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?',
      )
      .run(status, Date.now(), agentId, previous.revision ?? 0);
    if (changed.changes !== 1) throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    return toEntity(this.row(agentId)!);
  }

  create(input: CreateAgentIdentity): AgentIdentityRecord {
    requireText(input.workspaceId, 'workspaceId');
    const parent = input.parentAgentId ? this.row(input.parentAgentId) : undefined;
    if (input.parentAgentId && (!parent || parent.workspace_id !== input.workspaceId))
      throw new Error('Agent parent must belong to the same workspace.');
    const id = input.id ?? newAgentId();
    const existing = this.row(id);
    if (existing) {
      if (
        existing.workspace_id !== input.workspaceId ||
        existing.parent_agent_id !== (parent?.id ?? null) ||
        existing.store_id !== (input.bindingId ?? null)
      )
        throw new Error('AGENT_IDENTITY_REQUEST_CONFLICT');
      return toEntity(existing);
    }
    const timestamp = Date.now();
    this.db
      .prepare(`INSERT INTO agents (id, workspace_id, kind, parent_agent_id, store_id, name, status, created_at, updated_at)
      VALUES (?, ?, 'worker', ?, ?, ?, 'active', ?, ?)`)
      .run(
        id,
        input.workspaceId,
        parent?.id ?? null,
        input.bindingId ?? null,
        requireName(input.name),
        timestamp,
        timestamp,
      );
    return toEntity(this.row(id)!);
  }
  rename(agentId: string, name: string, expectedRevision?: number): AgentIdentityRecord {
    const current = this.requireRow(agentId);
    if (expectedRevision !== undefined && (current.revision ?? 0) !== expectedRevision)
      throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    const changed = this.db
      .prepare(
        'UPDATE agents SET name = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?',
      )
      .run(requireName(name), Date.now(), agentId, current.revision ?? 0);
    if (changed.changes !== 1) throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    return toEntity(this.row(agentId)!);
  }
  bind(agentId: string, bindingId: string, expectedRevision: number): AgentIdentityRecord {
    requireText(bindingId, 'bindingId');
    const current = this.requireRow(agentId);
    if ((current.revision ?? 0) !== expectedRevision)
      throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    if (
      current.parent_agent_id === null ||
      current.status !== 'active' ||
      current.store_id !== null
    )
      throw new Error('AGENT_BINDING_NOT_AVAILABLE');
    const changed = this.db
      .prepare(
        'UPDATE agents SET store_id=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=? AND store_id IS NULL AND status=?',
      )
      .run(bindingId, Date.now(), agentId, expectedRevision, 'active');
    if (changed.changes !== 1) throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    return toEntity(this.row(agentId)!);
  }
  remove(agentId: string): { agentId: string; sessionIds: string[] } {
    this.requireRow(agentId);
    // Do not cascade-delete identities whose execution the caller has not settled.
    if (this.db.prepare('SELECT id FROM agents WHERE parent_agent_id = ? LIMIT 1').get(agentId))
      throw new Error('Agent still has child identities.');
    // A savepoint keeps standalone cleanup atomic and joins a host transaction.
    this.db.exec('SAVEPOINT miao_identity_remove');
    try {
      const sessionIds = tableExists(this.db, 'sessions')
        ? (
            this.db.prepare('SELECT id FROM sessions WHERE agent_id = ?').all(agentId) as Array<{
              id: string;
            }>
          ).map((row) => row.id)
        : [];
      if (sessionIds.length) {
        // Explicit cleanup preserves semantics even when the host disables foreign keys.
        if (tableExists(this.db, 'transcripts'))
          this.db
            .prepare(
              'DELETE FROM transcripts WHERE session_id IN (SELECT id FROM sessions WHERE agent_id = ?)',
            )
            .run(agentId);
        this.db.prepare('DELETE FROM sessions WHERE agent_id = ?').run(agentId);
      }
      this.db.prepare('DELETE FROM agents WHERE id = ?').run(agentId);
      this.db.exec('RELEASE SAVEPOINT miao_identity_remove');
      return { agentId, sessionIds };
    } catch (error) {
      this.db.exec('ROLLBACK TO SAVEPOINT miao_identity_remove');
      this.db.exec('RELEASE SAVEPOINT miao_identity_remove');
      throw error;
    }
  }
  private row(agentId: string): AgentRow | undefined {
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as
      | AgentRow
      | undefined;
  }
  private requireRow(agentId: string): AgentRow {
    const row = this.row(agentId);
    if (!row) throw new Error(`Agent not found: ${agentId}`);
    return row;
  }
  private managerRow(workspaceId: string): AgentRow | undefined {
    return this.db
      .prepare("SELECT * FROM agents WHERE workspace_id = ? AND kind = 'manager'")
      .get(workspaceId) as AgentRow | undefined;
  }
}
function newAgentId(): string {
  return `ag_${randomUUID()}`;
}
function toEntity(row: AgentRow): AgentIdentityRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    parentAgentId: row.parent_agent_id,
    bindingId: row.store_id,
    name: row.name,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision ?? 0,
  };
}
