/**
 * Miao storage schema — the tables Miao owns *outside* of agent sessions.
 *
 * Ownership is the point. `sessions` and `transcripts` belong to
 * `SqliteAgentSessionStore`, which creates and writes them; declaring them here
 * as well is exactly how the transcript table ended up with a column the writer
 * never used (`message_count` vs `turns`), breaking every session write. This
 * module therefore creates only what the session store does not.
 *
 * Workspace/browser-tab DDL was retired with the product Browser storage path.
 */

export type { SqliteDatabase } from '../foundation/contracts/index';
import { type SqliteDatabase } from '../foundation/contracts/sqlite';
import { StorageMigrationError } from '../foundation/contracts/storage-migration';

/** Versions this build can read. Scope owners still perform their own migrations. */
export const AGENT_STORAGE_BUILD_VERSIONS: Readonly<Record<string, number>> = Object.freeze({
  'runtime-storage': 1,
  'agent-registry': 3,
  'agent-memory': 2,
  'agent-sessions': 9,
  'agent-service-request': 1,
  'session-display': 1,
  'run-reports': 4,
  harness: 5,
});

/** Read-only check before any scope starts migrating a shared database. */
export function preflightAgentStorage(db: SqliteDatabase): void {
  if (
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()
  )
    return;
  const rows = db
    .prepare('SELECT scope, MAX(version) AS version FROM schema_migrations GROUP BY scope')
    .all() as Array<{ scope: string; version: number }>;
  for (const row of rows) {
    const supported = AGENT_STORAGE_BUILD_VERSIONS[row.scope];
    // Other applications can share a database; only the Agent's scopes are ours to judge.
    if (supported !== undefined && row.version > supported)
      throw new StorageMigrationError(
        'SCHEMA_NEWER_THAN_BUILD',
        row.scope,
        `Stored version ${row.version} exceeds supported version ${supported}`,
      );
  }
}
