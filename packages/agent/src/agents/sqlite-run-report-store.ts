import { decryptStoredText } from '../storage/legacy-aad';
import { runStorageMigrations, tableExists, legacyColumns } from '../foundation/storage/index';
import { randomUUID } from 'node:crypto';
import {
  MiaoRunProgressSchema,
  AgentReportContentSchema,
  type SqliteDatabase,
} from '../foundation/contracts/index';
import { AgentStorageCipher } from '../storage/storage-cipher';
import {
  canonicalRunCompletion,
  runProgress,
  type CreateMiaoRunInput,
  type MiaoRunCompletion,
  type MiaoRunEvidenceRef,
  type MiaoRunFailure,
  type MiaoRunId,
  type MiaoRunListFilter,
  type MiaoRunReport,
  type MiaoRunReportStore,
  type MiaoRunStatus,
} from './run-report';

export const RUN_REPORT_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS agent_runs (
  run_id                TEXT PRIMARY KEY,
  agent_id              TEXT NOT NULL,
  workspace_id          TEXT NOT NULL,
  requested_by_agent_id TEXT,
  session_id            TEXT,
  task                  TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN (
                          'queued', 'running', 'waiting_for_user',
                          'succeeded', 'failed', 'cancelled'
                        )),
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  started_at            INTEGER,
  completed_at          INTEGER,
  summary               TEXT,
  detailed_report       TEXT,
  report_content        TEXT,
  evidence_refs         TEXT NOT NULL DEFAULT '[]',
  needs_review          INTEGER NOT NULL DEFAULT 0,
  failure_code          TEXT,
  failure_message       TEXT,
  progress_json         TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_workspace_created
  ON agent_runs(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_created
  ON agent_runs(agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_session_created
  ON agent_runs(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status_updated
  ON agent_runs(status, updated_at DESC);
`;

interface RunRow {
  run_id: string;
  agent_id: string;
  workspace_id: string;
  requested_by_agent_id: string | null;
  session_id: string | null;
  task: string;
  status: MiaoRunStatus;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
  summary: string | null;
  detailed_report: string | null;
  report_content: string | null;
  evidence_refs: string;
  needs_review: number;
  failure_code: string | null;
  failure_message: string | null;
  progress_json: string | null;
}

export interface SqliteRunReportStoreOptions {
  now?: () => number;
  idFactory?: () => MiaoRunId;
  storageKey: Uint8Array;
}

/**
 * Durable run metadata and reports, independent of session/transcript storage.
 *
 * The store owns only `agent_runs`; it deliberately has no foreign keys to
 * Agent or Session tables so it can be integrated before their schema lands.
 * On construction, unresolved work is conservatively marked failed and flagged
 * for review. A restart cannot prove that an external side effect completed.
 */
export class SqliteRunReportStore implements MiaoRunReportStore {
  private readonly now: () => number;
  private readonly idFactory: () => MiaoRunId;
  private readonly cipher: AgentStorageCipher;

  constructor(
    private readonly db: SqliteDatabase,
    options: SqliteRunReportStoreOptions,
  ) {
    this.cipher = new AgentStorageCipher(options.storageKey);
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.db.exec('PRAGMA secure_delete = ON');
    let legacy: string[] = [];
    runStorageMigrations(db, {
      scope: 'run-reports',
      adoptLegacy: (db) => {
        legacy = legacyColumns(db, 'agent_runs');
        return !tableExists(db, 'agent_runs')
          ? 0
          : !legacy.includes('report_content')
            ? 1
            : !legacy.includes('progress_json')
              ? 2
              : 3;
      },
      migrations: [
        {
          version: 1,
          name: 'run-reports',
          up: (db) =>
            db.exec(
              RUN_REPORT_SCHEMA_DDL.replace('  report_content        TEXT,', '')
                .replace('  progress_json         TEXT', '')
                .replace('  failure_message       TEXT,', '  failure_message       TEXT'),
            ),
        },
        {
          version: 2,
          name: 'report-content',
          up: (db) => db.exec('ALTER TABLE agent_runs ADD COLUMN report_content TEXT'),
        },
        {
          version: 3,
          name: 'run-progress',
          up: (db) => {
            if (!legacy.includes('progress_json'))
              db.exec('ALTER TABLE agent_runs ADD COLUMN progress_json TEXT');
          },
        },
        { version: 4, name: 'sensitive-values', up: () => this.migrateSensitiveValues() },
      ],
    });
    for (const row of db.prepare('SELECT * FROM agent_runs').all() as RunRow[])
      toRun(row, this.cipher);
    this.recoverNonterminalRuns();
  }

  purgeSessions(sessionIds: readonly string[]): void {
    for (let index = 0; index < sessionIds.length; index += 400) {
      const part = sessionIds.slice(index, index + 400);
      this.db
        .prepare(`DELETE FROM agent_runs WHERE session_id IN (${part.map(() => '?').join(',')})`)
        .run(...part);
    }
  }

  create(input: CreateMiaoRunInput): MiaoRunReport {
    const now = this.now();
    const run: MiaoRunReport = {
      runId: this.idFactory(),
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      requestedByAgentId: input.requestedByAgentId,
      sessionId: input.sessionId,
      task: input.task,
      progress: runProgress('queued'),
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      evidenceRefs: [],
      needsReview: false,
    };
    this.db
      .prepare(`
      INSERT INTO agent_runs (
        run_id, agent_id, workspace_id, requested_by_agent_id, session_id,
        task, status, created_at, updated_at, evidence_refs
      ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
    `)
      .run(
        run.runId,
        run.agentId,
        run.workspaceId,
        run.requestedByAgentId ?? null,
        run.sessionId ?? null,
        this.encrypt(run.runId, 'task', run.task),
        run.createdAt,
        run.updatedAt,
        this.encrypt(run.runId, 'evidence_refs', '[]'),
      );
    return run;
  }

  get(runId: MiaoRunId): MiaoRunReport | undefined {
    const row = this.db.prepare('SELECT * FROM agent_runs WHERE run_id = ?').get(runId) as
      | RunRow
      | undefined;
    return row ? toRun(row, this.cipher) : undefined;
  }

  list(filter: MiaoRunListFilter = {}): MiaoRunReport[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.workspaceId !== undefined) {
      where.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.agentId !== undefined) {
      where.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length === 0) return [];
      where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }

    const limit = boundedInteger(filter.limit, 100, 1, 500);
    const offset = boundedInteger(filter.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_runs ${clause} ORDER BY created_at DESC, run_id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as RunRow[];
    return rows.map((row) => toRun(row, this.cipher));
  }

  setProgress(runId: MiaoRunId, progress?: MiaoRunReport['progress']): MiaoRunReport | undefined {
    this.db
      .prepare(
        "UPDATE agent_runs SET progress_json = ?, updated_at = ? WHERE run_id = ? AND status = 'running'",
      )
      .run(
        progress
          ? this.encrypt(runId, 'progress', JSON.stringify(MiaoRunProgressSchema.parse(progress)))
          : null,
        this.now(),
        runId,
      );
    return this.get(runId);
  }

  start(runId: MiaoRunId): MiaoRunReport | undefined {
    const now = this.now();
    this.db
      .prepare(`
      UPDATE agent_runs
         SET status = 'running', progress_json = NULL, started_at = COALESCE(started_at, ?), updated_at = ?
       WHERE run_id = ? AND status = 'queued'
    `)
      .run(now, now, runId);
    return this.get(runId);
  }

  waitForUser(runId: MiaoRunId): MiaoRunReport | undefined {
    this.db
      .prepare(`
      UPDATE agent_runs SET status = 'waiting_for_user', progress_json = NULL, updated_at = ?
       WHERE run_id = ? AND status IN ('queued', 'running')
    `)
      .run(this.now(), runId);
    return this.get(runId);
  }

  resume(runId: MiaoRunId): MiaoRunReport | undefined {
    const now = this.now();
    this.db
      .prepare(`
      UPDATE agent_runs
         SET status = 'running', progress_json = NULL, started_at = COALESCE(started_at, ?), updated_at = ?
       WHERE run_id = ? AND status = 'waiting_for_user'
    `)
      .run(now, now, runId);
    return this.get(runId);
  }

  /** First terminal writer wins; repeated completion calls never replace its report. */
  complete(runId: MiaoRunId, completion: MiaoRunCompletion): MiaoRunReport | undefined {
    completion = canonicalRunCompletion(completion);
    const now = this.now();
    this.db
      .prepare(`
      UPDATE agent_runs
         SET status = 'succeeded', completed_at = ?, updated_at = ?, summary = ?,
             detailed_report = ?, report_content = ?, evidence_refs = ?, needs_review = 0,
             failure_code = NULL, failure_message = NULL
       WHERE run_id = ? AND status IN ('queued', 'running', 'waiting_for_user')
    `)
      .run(
        now,
        now,
        this.encrypt(runId, 'summary', completion.summary),
        this.encrypt(runId, 'detailed_report', completion.detailedReport),
        completion.reportContent
          ? this.encrypt(runId, 'report_content', JSON.stringify(completion.reportContent))
          : null,
        this.encrypt(runId, 'evidence_refs', JSON.stringify(completion.evidenceRefs ?? [])),
        runId,
      );
    return this.get(runId);
  }

  fail(runId: MiaoRunId, failure: MiaoRunFailure): MiaoRunReport | undefined {
    failure = canonicalRunCompletion(failure);
    const now = this.now();
    this.db
      .prepare(`
      UPDATE agent_runs
         SET status = 'failed', completed_at = ?, updated_at = ?, summary = ?,
             detailed_report = ?, report_content = ?, evidence_refs = ?, needs_review = ?,
             failure_code = ?, failure_message = ?
       WHERE run_id = ? AND status IN ('queued', 'running', 'waiting_for_user')
    `)
      .run(
        now,
        now,
        this.encrypt(runId, 'summary', failure.summary),
        this.encrypt(runId, 'detailed_report', failure.detailedReport),
        failure.reportContent
          ? this.encrypt(runId, 'report_content', JSON.stringify(failure.reportContent))
          : null,
        this.encrypt(runId, 'evidence_refs', JSON.stringify(failure.evidenceRefs ?? [])),
        failure.needsReview ? 1 : 0,
        failure.failureCode ? this.encrypt(runId, 'failure_code', failure.failureCode) : null,
        failure.failureMessage
          ? this.encrypt(runId, 'failure_message', failure.failureMessage)
          : null,
        runId,
      );
    return this.get(runId);
  }

  cancel(runId: MiaoRunId): MiaoRunReport | undefined {
    const now = this.now();
    this.db
      .prepare(`
      UPDATE agent_runs
         SET status = 'cancelled', completed_at = ?, updated_at = ?,
             summary = COALESCE(summary, ?),
             detailed_report = COALESCE(detailed_report, ?),
             needs_review = 1, failure_code = ?
       WHERE run_id = ? AND status IN ('queued', 'running', 'waiting_for_user')
    `)
      .run(
        now,
        now,
        this.encrypt(runId, 'summary', 'Run cancelled'),
        this.encrypt(
          runId,
          'detailed_report',
          'Run cancelled before completion could be confirmed.',
        ),
        this.encrypt(runId, 'failure_code', 'cancelled'),
        runId,
      );
    return this.get(runId);
  }

  /** Public for host startup code that explicitly coordinates recovery. */
  recoverNonterminalRuns(): number {
    const now = this.now();
    const pending = this.db
      .prepare(
        "SELECT run_id, summary, detailed_report FROM agent_runs WHERE status IN ('queued', 'running', 'waiting_for_user')",
      )
      .all() as Array<{ run_id: string; summary: string | null; detailed_report: string | null }>;
    if (!pending.length) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const update = this.db.prepare(
        `UPDATE agent_runs SET status = 'failed', completed_at = ?, updated_at = ?, needs_review = 1, summary = ?, detailed_report = ?, failure_code = ?, failure_message = ? WHERE run_id = ?`,
      );
      for (const row of pending)
        update.run(
          now,
          now,
          row.summary ??
            this.encrypt(row.run_id, 'summary', 'Run interrupted when the runtime stopped'),
          row.detailed_report ??
            this.encrypt(
              row.run_id,
              'detailed_report',
              'The runtime restarted before this run reached a confirmed terminal state. Review available evidence before treating the task as complete.',
            ),
          this.encrypt(row.run_id, 'failure_code', 'interrupted'),
          this.encrypt(
            row.run_id,
            'failure_message',
            'Runtime stopped before completion was confirmed',
          ),
          row.run_id,
        );
      this.db.exec('COMMIT');
      return pending.length;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private encrypt(runId: string, field: string, value: string): string {
    return this.cipher.encryptText(value, runContext(runId, field));
  }

  private migrateSensitiveValues(): void {
    const rows = this.db.prepare('SELECT * FROM agent_runs').all() as RunRow[];
    const update = this.db.prepare(
      'UPDATE agent_runs SET task = ?, summary = ?, detailed_report = ?, evidence_refs = ?, failure_code = ?, failure_message = ? WHERE run_id = ?',
    );
    for (const row of rows)
      update.run(
        encryptLegacy(this.cipher, row.run_id, 'task', row.task),
        encryptLegacy(this.cipher, row.run_id, 'summary', row.summary),
        encryptLegacy(this.cipher, row.run_id, 'detailed_report', row.detailed_report),
        encryptLegacy(this.cipher, row.run_id, 'evidence_refs', row.evidence_refs),
        encryptLegacy(this.cipher, row.run_id, 'failure_code', row.failure_code),
        encryptLegacy(this.cipher, row.run_id, 'failure_message', row.failure_message),
        row.run_id,
      );
  }
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function toRun(row: RunRow, cipher: AgentStorageCipher): MiaoRunReport {
  return {
    runId: row.run_id,
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    requestedByAgentId: row.requested_by_agent_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    task: decryptStoredText(cipher, row.task, runContext(row.run_id, 'task')),
    status: row.status,
    progress:
      row.status === 'running' && row.progress_json
        ? MiaoRunProgressSchema.parse(
            JSON.parse(
              decryptStoredText(cipher, row.progress_json, runContext(row.run_id, 'progress')),
            ),
          )
        : runProgress(row.status),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    summary:
      row.summary === null
        ? undefined
        : decryptStoredText(cipher, row.summary, runContext(row.run_id, 'summary')),
    detailedReport:
      row.detailed_report === null
        ? undefined
        : decryptStoredText(cipher, row.detailed_report, runContext(row.run_id, 'detailed_report')),
    reportContent:
      row.report_content == null
        ? undefined
        : AgentReportContentSchema.parse(
            JSON.parse(
              decryptStoredText(
                cipher,
                row.report_content,
                runContext(row.run_id, 'report_content'),
              ),
            ),
          ),
    evidenceRefs: JSON.parse(
      decryptStoredText(cipher, row.evidence_refs, runContext(row.run_id, 'evidence_refs')),
    ) as MiaoRunEvidenceRef[],
    needsReview: row.needs_review !== 0,
    failureCode:
      row.failure_code === null
        ? undefined
        : decryptStoredText(cipher, row.failure_code, runContext(row.run_id, 'failure_code')),
    failureMessage:
      row.failure_message === null
        ? undefined
        : decryptStoredText(cipher, row.failure_message, runContext(row.run_id, 'failure_message')),
  };
}

function runContext(runId: string, field: string): string {
  return `miao:run:${runId}:${field}:v1`;
}
function encryptLegacy(
  cipher: AgentStorageCipher,
  runId: string,
  field: string,
  value: string | null,
): string | null {
  if (value === null) return null;
  const context = runContext(runId, field);
  return cipher.isEncryptedText(value)
    ? (decryptStoredText(cipher, value, context), value)
    : cipher.encryptText(value, context);
}

/** Read-only Host projection: no migration, recovery, or writes during first paint. */
export function readSavedRunReport(
  db: SqliteDatabase,
  key: Uint8Array,
  workspaceId: string,
  runId: string,
): MiaoRunReport | null {
  const row = db
    .prepare('SELECT * FROM agent_runs WHERE workspace_id=? AND run_id=?')
    .get(workspaceId, runId) as RunRow | undefined;
  return row ? toRun(row, new AgentStorageCipher(key)) : null;
}
