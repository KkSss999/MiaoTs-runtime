// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { AgentRunId } from './ids';

import type { AgentErrorCode } from './errors';

export type MiaoWorkflowStepState = 'pending' | 'active' | 'done' | 'error';

/** A durable, user-readable record of one tool operation in an Agent run. */
export interface MiaoWorkflowStep {
  id: string;
  runId?: AgentRunId;
  title: string;
  detail?: string;
  state: MiaoWorkflowStepState;
  toolName: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  /** Display outcome from the actual tool result; independent of transport completion. */
  resultStatus?: import('./operation-presentation').OperationResultStatus;
  error?: string;
  errorCode?: AgentErrorCode;
  trail?: {
    url?: string;
    ref?: string;
    riskLevel: 'read' | 'navigation' | 'write' | 'destructive';
    code?: string;
    navigationChanged?: boolean;
    snapshotInvalidated?: boolean;
  };
}

/** Elapsed time for one prompt-driven Agent run, independent of tool count. */
export interface MiaoWorkflowRun {
  runId: AgentRunId;
  /** Index of the originating user message in the stored provider transcript. */
  userMessageIndex: number;
  /** Last provider transcript message emitted by this run. */
  endMessageIndex: number;
  startedAt: number;
  endedAt: number;
  durationMs: number;
}

/** Framework operation labels. Plugins supply their own persisted presentation titles. */
const TOOL_TITLES: Readonly<Record<string, string>> = {
  exec: 'Run command',
  file_read: 'Read file',
  file_write: 'Write file',
  file_edit: 'Edit file',
  context_result_read: 'Read full result',
  ask_user: 'Ask user',
};

/** A stable, human-readable title for the tool that ran. */
export function describeMiaoTool(toolName: string): string {
  return TOOL_TITLES[toolName] ?? toolName.replace(/_/g, ' ');
}

/** A short, safe detail line derived from the arguments already shown live. */
export function describeMiaoToolDetail(toolName: string, args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined;
  const record = args as Record<string, unknown>;
  if (typeof record.url === 'string') {
    try {
      return new URL(record.url).host;
    } catch {
      return record.url;
    }
  }
  if (typeof record.path === 'string') return record.path.slice(0, 120);
  const target = record.target;
  if (
    target &&
    typeof target === 'object' &&
    typeof (target as { name?: unknown }).name === 'string'
  )
    return `“${(target as { name: string }).name.slice(0, 60)}”`;
  if (typeof record.ref === 'string') return `元素 ${record.ref}`;
  if (typeof record.text === 'string') return record.text.slice(0, 80);
  if (typeof record.query === 'string') return record.query.slice(0, 80);
  return undefined;
}
