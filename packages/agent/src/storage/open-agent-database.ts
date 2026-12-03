import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SqliteDatabase, SqliteRunResult } from '../foundation/contracts/sqlite';
import { bindMigrationBackup } from '../foundation/storage/index';
import { createSqliteAgentPersistence, type AgentPersistence } from './agent-persistence';

/** Scope and versions of the first pending migration. Later scopes reuse this snapshot. */
export interface AgentDatabaseBackupInfo {
  readonly scope: string;
  readonly fromVersion: number;
  readonly toVersion: number;
}

export interface OpenAgentDatabaseOptions {
  /** Filesystem path. `:memory:` and empty paths are rejected. */
  readonly path: string;
  /** Exactly 32 bytes. */
  readonly storageKey: Uint8Array;
  /**
   * Called once for the first pending migration of this file.
   * Later scopes reuse that snapshot.
   * Create the backup file and return its path. Throw to abort before any schema change.
   * When omitted, the opener writes `backup-<uuid>.sqlite` beside the database with `VACUUM INTO`.
   */
  readonly backup?: (info: AgentDatabaseBackupInfo) => string;
}

/** Persistence for `createAgentApplication`, plus the host's close for the SQLite file. */
export interface OpenedAgentDatabase {
  readonly persistence: AgentPersistence;
  close(): void;
}

/**
 * Open or create a SQLite file, run agent migrations, and return persistence.
 * A file that already matches this build does not write another backup.
 * `close()` releases the file and does nothing on a second call.
 */
export function openAgentDatabase(options: OpenAgentDatabaseOptions): OpenedAgentDatabase {
  const filePath = requireFilePath(options.path);
  requireStorageKey(options.storageKey);
  const database = new DatabaseSync(filePath);
  try {
    const sqlite = adaptDatabase(database);
    bindMigrationBackup(sqlite, {
      backup(info) {
        if (!options.backup) return vacuumBeside(database, filePath);
        return requireBackupPath(options.backup(info));
      },
    });
    const persistence = createSqliteAgentPersistence(sqlite, options.storageKey);
    let closed = false;
    return {
      persistence,
      close() {
        if (closed) return;
        closed = true;
        database.close();
      },
    };
  } catch (error) {
    try {
      database.close();
    } catch {
      // Report the migration or backup failure. Closing is only cleanup.
    }
    throw error;
  }
}

function requireFilePath(filePath: string): string {
  if (typeof filePath !== 'string' || filePath.trim() === '')
    throw new Error('Agent database path is required.');
  if (filePath.trim() === ':memory:')
    throw new Error('Agent database path must be a filesystem file.');
  return filePath;
}

function requireStorageKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32)
    throw new Error('Agent storage key must be 32 bytes.');
}

function requireBackupPath(filePath: string): string {
  if (typeof filePath !== 'string' || filePath.trim() === '')
    throw new Error('Agent database backup path is required.');
  return filePath;
}

function vacuumBeside(database: DatabaseSync, filePath: string): string {
  const destination = path.join(path.dirname(filePath), `backup-${randomUUID()}.sqlite`);
  database.prepare('VACUUM INTO ?').run(destination);
  return destination;
}

function adaptDatabase(database: DatabaseSync): SqliteDatabase {
  return {
    exec(sql) {
      database.exec(sql);
    },
    prepare(sql) {
      const statement = database.prepare(sql);
      return {
        run(...params): SqliteRunResult {
          const result = statement.run(...(params as never[]));
          return {
            changes: typeof result.changes === 'bigint' ? Number(result.changes) : result.changes,
            lastInsertRowid: result.lastInsertRowid,
          };
        },
        get(...params) {
          return statement.get(...(params as never[]));
        },
        all(...params) {
          return statement.all(...(params as never[]));
        },
      };
    },
    close() {
      database.close();
    },
  };
}
