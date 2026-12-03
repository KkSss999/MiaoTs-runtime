// Framework dependency slice; preserves legacy persisted shapes during adoption.
import {
  StorageMigrationError,
  validateMigrationSpec,
  type StorageBackupPort,
  type StorageMigrationSpec,
  type StorageMigrationOptions,
  type StorageMigrationReport,
} from '../contracts/storage-migration';
import { type SqliteDatabase } from '../contracts/sqlite';

const backups = new WeakMap<SqliteDatabase, StorageBackupPort>();

/**
 * The first snapshot taken through a handle's bound backup. Scopes sharing one file migrate one
 * after another; later scopes reuse it, so the pristine pre-migration copy is made once, is not
 * rotated out by copies of already-migrated state, and a large file is not copied once per scope.
 */
const snapshots = new WeakMap<SqliteDatabase, string>();

/** The host binds a file backup implementation before constructing any stores. */
export function bindMigrationBackup(db: SqliteDatabase, backup: StorageBackupPort): void {
  backups.set(db, backup);
}

export function tableExists(db: SqliteDatabase, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
}

/** Real structure is inspected only during legacy adoption, never as a version marker. */
export function legacyColumns(db: SqliteDatabase, table: string): string[] {
  return (
    db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table) as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

export function storageVersion(db: SqliteDatabase, scope: string): number {
  if (!tableExists(db, 'schema_migrations')) return 0;
  return (
    (
      db
        .prepare('SELECT MAX(version) AS version FROM schema_migrations WHERE scope = ?')
        .get(scope) as { version: number | null }
    ).version ?? 0
  );
}

/** Single-version schemas still go through adoption, backup and the transaction runner. */
export function baselineSpec(
  scope: string,
  ddl: string,
  tables: Record<string, readonly string[]>,
): StorageMigrationSpec {
  return {
    scope,
    migrations: [{ version: 1, name: 'initial-schema', up: (db) => db.exec(ddl) }],
    adoptLegacy: (db) => {
      let complete = true;
      for (const [table, required] of Object.entries(tables)) {
        if (!tableExists(db, table)) {
          complete = false;
          continue;
        }
        const columns = legacyColumns(db, table);
        if (required.some((name) => !columns.includes(name)))
          throw new Error(`${scope}: incompatible legacy table ${table}`);
      }
      return complete ? 1 : 0;
    },
  };
}

export function runStorageMigrations(
  db: SqliteDatabase,
  spec: StorageMigrationSpec,
  options?: StorageMigrationOptions,
): StorageMigrationReport {
  const problem = validateMigrationSpec(spec);
  if (problem) throw new StorageMigrationError('INVALID_PLAN', spec.scope, problem);
  const latest = spec.migrations.length;
  let current = storageVersion(db, spec.scope);
  let adopted: number | null = null;
  if (!current && spec.adoptLegacy) {
    const version = spec.adoptLegacy(db);
    if (!Number.isInteger(version) || version < 0)
      throw new StorageMigrationError('INVALID_PLAN', spec.scope, 'Invalid legacy version');
    if (version > 0) {
      current = version;
      adopted = version;
    }
  }
  if (current > latest)
    throw new StorageMigrationError(
      'SCHEMA_NEWER_THAN_BUILD',
      spec.scope,
      `Stored version ${current} exceeds build version ${latest}`,
    );
  const report: StorageMigrationReport = {
    scope: spec.scope,
    fromVersion: current,
    toVersion: current,
    applied: [],
    adoptedFromLegacy: adopted,
    backupPath: null,
  };
  if (current === latest && adopted === null) return report;
  // Adoption alone only records the version of tables that already exist; nothing changes, so nothing to restore.
  const pending = spec.migrations.some((step) => step.version > current);
  let backupPath: string | null = null;
  if (pending) {
    try {
      const bound = backups.get(db);
      const backup = options?.backup ?? bound;
      if (backup) {
        const reuse = !options?.backup ? snapshots.get(db) : undefined;
        backupPath =
          reuse ??
          backup.backup({
            scope: spec.scope,
            fromVersion: current,
            toVersion: latest,
          });
        if (!options?.backup && bound) snapshots.set(db, backupPath);
      } else {
        const files = db.prepare('PRAGMA database_list').all() as Array<{
          file: string;
        }>;
        if (files.some((row) => row.file))
          throw new Error('Host must bind a migration backup for persistent databases');
        backupPath = ':memory:';
      }
    } catch (cause) {
      throw new StorageMigrationError(
        'BACKUP_FAILED',
        spec.scope,
        'Cannot back up database',
        null,
        { cause },
      );
    }
  }
  const now = options?.now ?? Date.now;
  const transaction = (version: number, work: () => void) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS schema_migrations (scope TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, adopted INTEGER NOT NULL, PRIMARY KEY(scope, version))',
      );
      work();
      db.exec('COMMIT');
    } catch (cause) {
      db.exec('ROLLBACK');
      if (cause instanceof StorageMigrationError && cause.code === 'SCHEMA_NEWER_THAN_BUILD')
        throw cause;
      throw new StorageMigrationError(
        'MIGRATION_FAILED',
        spec.scope,
        `Migration ${version} failed`,
        version,
        { cause },
      );
    }
  };
  if (adopted !== null)
    transaction(adopted, () => {
      const version = storageVersion(db, spec.scope);
      if (version > latest)
        throw new StorageMigrationError(
          'SCHEMA_NEWER_THAN_BUILD',
          spec.scope,
          'Database advanced beyond this build',
        );
      if (version >= adopted!) return;
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?, 1)').run(
        spec.scope,
        adopted,
        spec.migrations[adopted - 1]!.name,
        now(),
      );
    });
  const applied: number[] = [];
  for (const migration of spec.migrations.filter((step) => step.version > current)) {
    transaction(migration.version, () => {
      // Re-read under the write lock: Main and the utility process can open the same file.
      const version = storageVersion(db, spec.scope);
      if (version > latest)
        throw new StorageMigrationError(
          'SCHEMA_NEWER_THAN_BUILD',
          spec.scope,
          'Database advanced beyond this build',
        );
      if (version >= migration.version) return;
      migration.up(db);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?, 0)').run(
        spec.scope,
        migration.version,
        migration.name,
        now(),
      );
      applied.push(migration.version);
    });
  }
  return {
    ...report,
    toVersion: storageVersion(db, spec.scope),
    applied,
    backupPath,
  };
}
