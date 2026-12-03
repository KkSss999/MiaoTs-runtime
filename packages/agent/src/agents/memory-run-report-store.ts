import { MiaoRunProgressSchema } from '../foundation/contracts/index';
import { randomUUID } from 'node:crypto';
import {
  canonicalRunCompletion,
  runProgress,
  type CreateMiaoRunInput,
  type MiaoRunCompletion,
  type MiaoRunFailure,
  type MiaoRunListFilter,
  type MiaoRunReport,
  type MiaoRunReportStore,
} from './run-report';

/** Ephemeral counterpart of the SQLite store for tests and nonpersistent hosts. */
export class MemoryRunReportStore implements MiaoRunReportStore {
  private readonly rows = new Map<string, MiaoRunReport>();

  create(input: CreateMiaoRunInput): MiaoRunReport {
    const now = Date.now();
    const row: MiaoRunReport = {
      runId: randomUUID(),
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      requestedByAgentId: input.requestedByAgentId,
      sessionId: input.sessionId,
      task: input.task,
      status: 'queued',
      progress: runProgress('queued'),
      createdAt: now,
      updatedAt: now,
      evidenceRefs: [],
      needsReview: false,
    };
    this.rows.set(row.runId, row);
    return row;
  }

  get(runId: string): MiaoRunReport | undefined {
    return this.rows.get(runId);
  }

  purgeSessions(sessionIds: readonly string[]): void {
    const doomed = new Set(sessionIds);
    for (const [id, row] of [...this.rows])
      if (row.sessionId && doomed.has(row.sessionId)) this.rows.delete(id);
  }

  list(filter: MiaoRunListFilter = {}): MiaoRunReport[] {
    const statuses =
      filter.status === undefined
        ? null
        : new Set(Array.isArray(filter.status) ? filter.status : [filter.status]);
    return [...this.rows.values()]
      .filter(
        (row) =>
          (filter.workspaceId === undefined || row.workspaceId === filter.workspaceId) &&
          (filter.agentId === undefined || row.agentId === filter.agentId) &&
          (statuses === null || statuses.has(row.status)),
      )
      .sort((a, b) => b.createdAt - a.createdAt || b.runId.localeCompare(a.runId))
      .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? 100));
  }

  setProgress(runId: string, progress?: MiaoRunReport['progress']): MiaoRunReport | undefined {
    const row = this.rows.get(runId);
    if (!row || row.status !== 'running') return row;
    const next = {
      ...row,
      progress: progress ? MiaoRunProgressSchema.parse(progress) : runProgress(row.status),
      updatedAt: Date.now(),
    };
    this.rows.set(runId, next);
    return next;
  }

  start(runId: string): MiaoRunReport | undefined {
    return this.transition(runId, ['queued'], { status: 'running', startedAt: Date.now() });
  }
  waitForUser(runId: string): MiaoRunReport | undefined {
    return this.transition(runId, ['queued', 'running'], { status: 'waiting_for_user' });
  }
  resume(runId: string): MiaoRunReport | undefined {
    return this.transition(runId, ['waiting_for_user'], { status: 'running' });
  }
  complete(runId: string, completion: MiaoRunCompletion): MiaoRunReport | undefined {
    completion = canonicalRunCompletion(completion);
    return this.transition(runId, ['queued', 'running', 'waiting_for_user'], {
      status: 'succeeded',
      completedAt: Date.now(),
      summary: completion.summary,
      detailedReport: completion.detailedReport,
      reportContent: completion.reportContent,
      evidenceRefs: completion.evidenceRefs ?? [],
      needsReview: false,
    });
  }
  fail(runId: string, failure: MiaoRunFailure): MiaoRunReport | undefined {
    failure = canonicalRunCompletion(failure);
    return this.transition(runId, ['queued', 'running', 'waiting_for_user'], {
      status: 'failed',
      completedAt: Date.now(),
      summary: failure.summary,
      detailedReport: failure.detailedReport,
      reportContent: failure.reportContent,
      evidenceRefs: failure.evidenceRefs ?? [],
      needsReview: failure.needsReview ?? false,
      failureCode: failure.failureCode,
      failureMessage: failure.failureMessage,
    });
  }
  cancel(runId: string): MiaoRunReport | undefined {
    return this.transition(runId, ['queued', 'running', 'waiting_for_user'], {
      status: 'cancelled',
      completedAt: Date.now(),
      summary: 'Run cancelled',
      detailedReport: 'Run cancelled before completion could be confirmed.',
      needsReview: true,
      failureCode: 'cancelled',
    });
  }

  private transition(
    runId: string,
    from: MiaoRunReport['status'][],
    patch: Partial<MiaoRunReport>,
  ): MiaoRunReport | undefined {
    const current = this.rows.get(runId);
    if (!current || !from.includes(current.status)) return current;
    const next = {
      ...current,
      ...patch,
      progress: runProgress(patch.status ?? current.status),
      updatedAt: Date.now(),
    };
    this.rows.set(runId, next);
    return next;
  }
}
