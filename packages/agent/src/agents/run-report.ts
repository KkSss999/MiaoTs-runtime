import {
  AgentReportContentSchema,
  renderAgentReportMarkdown,
  type AgentReportContent,
  type AgentRunId,
  type AgentSessionId,
  type MiaoRunEvidenceRef,
  type MiaoRunReport,
  type MiaoRunStatus,
} from '../foundation/contracts/index';

// The Run shapes are defined once, in contracts, and only re-exported here.
export type { MiaoRunEvidenceRef, MiaoRunReport, MiaoRunStatus };

/** Run identity is independent of both the long-lived Agent and its Session. */
export type MiaoRunId = AgentRunId;
export type MiaoRunEvidenceKind = MiaoRunEvidenceRef['kind'];

export interface CreateMiaoRunInput {
  agentId: string;
  workspaceId: string;
  requestedByAgentId?: string;
  sessionId?: AgentSessionId;
  task: string;
}

export interface MiaoRunCompletion {
  summary: string;
  detailedReport: string;
  reportContent?: AgentReportContent;
  evidenceRefs?: MiaoRunEvidenceRef[];
}

/** Storage boundaries keep the canonical structured content and Markdown consistent. */
export function canonicalRunCompletion<T extends MiaoRunCompletion>(completion: T): T {
  if (!completion.reportContent) return completion;
  const reportContent = AgentReportContentSchema.parse(completion.reportContent);
  return {
    ...completion,
    reportContent,
    summary: reportContent.conclusion,
    detailedReport: renderAgentReportMarkdown(reportContent),
  };
}

export interface MiaoRunFailure extends MiaoRunCompletion {
  failureCode?: string;
  failureMessage?: string;
  needsReview?: boolean;
}

export interface MiaoRunListFilter {
  workspaceId?: string;
  agentId?: string;
  status?: MiaoRunStatus | readonly MiaoRunStatus[];
  limit?: number;
  offset?: number;
}

export interface MiaoRunReportStore {
  create(input: CreateMiaoRunInput): MiaoRunReport;
  get(runId: MiaoRunId): MiaoRunReport | undefined;
  list(filter?: MiaoRunListFilter): MiaoRunReport[];
  setProgress(runId: MiaoRunId, progress?: MiaoRunReport['progress']): MiaoRunReport | undefined;
  start(runId: MiaoRunId): MiaoRunReport | undefined;
  waitForUser(runId: MiaoRunId): MiaoRunReport | undefined;
  resume(runId: MiaoRunId): MiaoRunReport | undefined;
  complete(runId: MiaoRunId, completion: MiaoRunCompletion): MiaoRunReport | undefined;
  fail(runId: MiaoRunId, failure: MiaoRunFailure): MiaoRunReport | undefined;
  cancel(runId: MiaoRunId): MiaoRunReport | undefined;
  /** Erase the Runs recorded for these Sessions, when a conversation is deleted. */
  purgeSessions?(sessionIds: readonly string[]): void;
}

/** Host-owned stage derived from the durable lifecycle; no model supplied progress. */
export function runProgress(status: MiaoRunStatus): MiaoRunReport['progress'] {
  if (status === 'queued') return { stage: '排队中' };
  if (status === 'running') return { stage: '执行中' };
  if (status === 'waiting_for_user') return { stage: '等待用户' };
  return undefined;
}
