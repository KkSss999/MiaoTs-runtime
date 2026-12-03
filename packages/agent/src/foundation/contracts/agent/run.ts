// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import type { AgentRunId, AgentSessionId } from './ids';

import type { AgentReportContent } from './report-content';

export const MiaoRunStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_for_user',
  'succeeded',
  'failed',
  'cancelled',
]);

export type MiaoRunStatus = z.infer<typeof MiaoRunStatusSchema>;

export interface MiaoRunEvidenceRef {
  id: string;
  kind: 'url' | 'file' | 'artifact' | 'event' | 'transcript' | 'other';
  label: string;
  uri?: string;
  excerpt?: string;
  createdAt?: number;
}

export const MiaoRunProgressSchema = z
  .object({
    stage: z.string().trim().min(1).max(200),
    step: z
      .object({ index: z.number().int().min(1), total: z.number().int().min(1) })
      .strict()
      .refine((step) => step.index <= step.total)
      .optional(),
  })
  .strict();

/** A durable task and its final report, separate from Agent and Session identity. */
export interface MiaoRunReport {
  runId: AgentRunId;
  agentId: string;
  workspaceId: string;
  requestedByAgentId?: string;
  sessionId?: AgentSessionId;
  task: string;
  status: MiaoRunStatus;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  summary?: string;
  detailedReport?: string;
  reportContent?: AgentReportContent;
  evidenceRefs: MiaoRunEvidenceRef[];
  /** True when recovery could not determine whether the work actually finished. */
  needsReview: boolean;
  failureCode?: string;
  failureMessage?: string;
  /**
   * What the run is doing now, written by the host from its own state (never by the model),
   * so the workbench can show progress. Absent for runs that do not report it.
   */
  progress?: { stage: string; step?: { index: number; total: number } };
}
