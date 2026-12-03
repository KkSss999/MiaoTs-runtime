// Framework dependency slice; preserves legacy persisted shapes during adoption.
/**
 * SQLite access, expressed as the smallest possible interface.
 *
 * Miao owns the schemas and the queries but never the driver, so no package
 * carries a native dependency: Electron injects `better-sqlite3`, tests inject
 * an in-memory stand-in (`node:sqlite`).
 *
 * Shared by the model library and the agent session store because both need the
 * same adapter and neither should define its own copy of the port.
 */
export interface SqliteRunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
