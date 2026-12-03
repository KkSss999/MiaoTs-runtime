// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { SqliteDatabase } from './sqlite';

/** Stable names of the owners that may migrate a file. Extend when a new owner appears. */
export type StorageScope = string;

export interface StorageMigration {
  /** 1, 2, 3 ... strictly increasing, no gaps, never renumbered or edited after release. */
  readonly version: number;
  /** Short kebab-case description, recorded with the version. */
  readonly name: string;
  /**
   * Apply the change. The runner owns the transaction (`BEGIN IMMEDIATE` ... `COMMIT`)
   * and records the version in the same transaction, so `up` must not manage
   * transactions, must not change `PRAGMA user_version`, and must be deterministic.
   * Data steps that need a key receive it through the closure that built the spec.
   */
  up(db: SqliteDatabase): void;
}

export interface StorageMigrationSpec {
  readonly scope: StorageScope;
  readonly migrations: readonly StorageMigration[];
  /**
   * Used once, only for a file that already has this scope's tables but no
   * `schema_migrations` rows for it. Return the migration version whose schema
   * the existing tables correspond to (0 when the scope has no tables yet). It
   * must inspect the real tables and columns, never trust a single marker, and
   * must not write.
   */
  readonly adoptLegacy?: (db: SqliteDatabase) => number;
}

/** Copies a database before its first pending migration. Implemented by Main. */
export interface StorageBackupPort {
  /**
   * Produce a consistent, restorable copy (WAL checkpointed or `VACUUM INTO`)
   * and return where it is. Throwing aborts the migration before any change.
   */
  backup(input: { scope: StorageScope; fromVersion: number; toVersion: number }): string;
}

export interface StorageMigrationOptions {
  readonly backup: StorageBackupPort;
  readonly now?: () => number;
}

export interface StorageMigrationReport {
  readonly scope: StorageScope;
  /** Version before this run, after any adoption. */
  readonly fromVersion: number;
  readonly toVersion: number;
  /** Versions applied by this run, in order. */
  readonly applied: readonly number[];
  /** Version recorded from existing tables by `adoptLegacy`, or null. */
  readonly adoptedFromLegacy: number | null;
  readonly backupPath: string | null;
}

export type StorageMigrationErrorCode =
  /** The plan itself is invalid: gap, duplicate, non-integer, or empty name. */
  | 'INVALID_PLAN'
  /** The file records a version this build does not know. Never downgrade or repair. */
  | 'SCHEMA_NEWER_THAN_BUILD'
  /** Backup failed; nothing was changed. */
  | 'BACKUP_FAILED'
  /** One migration failed; it was rolled back, earlier ones remain applied. */
  | 'MIGRATION_FAILED';

export class StorageMigrationError extends Error {
  constructor(
    readonly code: StorageMigrationErrorCode,
    readonly scope: StorageScope,
    message: string,
    readonly failedVersion: number | null = null,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'StorageMigrationError';
  }
}

/**
 * Pure validation shared by the runner and its tests.
 * Returns the first problem found, or null when the plan is well formed.
 */
export function validateMigrationSpec(spec: StorageMigrationSpec): string | null {
  if (!/^[a-z][a-z0-9-]*$/.test(spec.scope)) return `scope "${spec.scope}" must be kebab-case`;
  let expected = 1;
  for (const migration of spec.migrations) {
    if (!Number.isInteger(migration.version))
      return `version ${String(migration.version)} is not an integer`;
    if (migration.version !== expected)
      return `expected version ${expected}, found ${migration.version}`;
    if (!migration.name.trim()) return `version ${migration.version} has no name`;
    expected += 1;
  }
  return null;
}
