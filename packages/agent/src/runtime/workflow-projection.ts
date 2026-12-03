import {
  describeMiaoTool,
  describeMiaoToolDetail,
  presentToolCall,
  operationResultStatus,
  operationResultDetail,
  failedOperationStatus,
  resultStatusMessage,
  type MiaoAgentEvent,
  type MiaoCompactionMarker,
  type MiaoWorkflowRun,
  type MiaoWorkflowStep,
} from '../foundation/contracts/index';
import { spillDetail } from '../context/spill';

/**
 * The event -> workflow-step mapping shown above a conversation.
 *
 * It reads only what the event carries and writes only the four projection fields of the session, so
 * it can be asserted without a running agent. The persisted `workflow`/`workflowRuns` fields stay on
 * the session record: this module projects into them, it does not own storage.
 *
 * `messageCount` is the live transcript length, used to bound a run's message range.
 */
export interface WorkflowProjectionTarget {
  workflow: MiaoWorkflowStep[];
  workflowRuns: MiaoWorkflowRun[];
  lastCompaction?: MiaoCompactionMarker;
  activeWorkflowRun?: Pick<MiaoWorkflowRun, 'runId' | 'userMessageIndex' | 'startedAt'>;
}

export function recordWorkflow(
  projection: WorkflowProjectionTarget,
  messageCount: () => number,
  event: MiaoAgentEvent,
): void {
  if (
    event.type === 'context-compacted' &&
    event.boundaryMessageIndex !== undefined &&
    event.summarizedMessages > 0
  ) {
    projection.lastCompaction = {
      boundaryMessageIndex: event.boundaryMessageIndex,
      at: event.at,
      requested: event.requested,
      tokensBefore: event.tokensBefore,
      tokensAfter: event.tokensAfter,
      summarizedMessages: event.summarizedMessages,
      elidedObservations: event.elidedObservations,
    };
    return;
  }
  if (event.type === 'agent-started') {
    projection.activeWorkflowRun = {
      runId: event.runId,
      userMessageIndex: messageCount(),
      startedAt: event.at,
    };
    return;
  }

  if (event.type === 'tool-started') {
    const step: MiaoWorkflowStep = {
      id: event.toolCallId,
      runId: event.runId,
      title: presentToolCall(event.toolName, event.args)?.title ?? describeMiaoTool(event.toolName),
      detail:
        presentToolCall(event.toolName, event.args)?.detail ??
        describeMiaoToolDetail(event.toolName, event.args),
      state: 'active',
      toolName: event.toolName,
      startedAt: event.at,
    };
    const existing = projection.workflow.findIndex((candidate) => candidate.id === step.id);
    if (existing === -1) projection.workflow = [...projection.workflow, step];
    else
      projection.workflow = projection.workflow.map((candidate, index) =>
        index === existing ? step : candidate,
      );
    return;
  }

  if (event.type === 'tool-completed' || event.type === 'tool-failed') {
    projection.workflow = projection.workflow.map((step) => {
      if (step.id !== event.toolCallId) return step;
      const resultStatus =
        event.type === 'tool-completed'
          ? operationResultStatus(event.result, event.toolName)
          : failedOperationStatus(event.error);
      const resultDetail =
        event.type === 'tool-completed'
          ? operationResultDetail(event.result, event.toolName)
          : undefined;
      const detail = resultDetail
        ? [step.detail, resultDetail].filter(Boolean).join(' · ')
        : step.detail;
      return event.type === 'tool-completed'
        ? {
            ...step,
            state: 'done',
            endedAt: event.at,
            durationMs: event.durationMs,
            detail: spillDetail(event.result, detail),
            ...(resultStatus ? { resultStatus } : {}),
          }
        : {
            ...step,
            state: 'error',
            endedAt: event.at,
            durationMs: event.durationMs,
            error: resultStatusMessage(resultStatus) ?? event.error.message,
            errorCode: event.error.code,
            ...(resultStatus ? { resultStatus } : {}),
          };
    });
    return;
  }

  if (event.type === 'browser-tool') {
    let stepIndex = event.toolCallId
      ? projection.workflow.findIndex((step) => step.id === event.toolCallId)
      : -1;
    if (stepIndex === -1) {
      for (let index = projection.workflow.length - 1; index >= 0; index -= 1) {
        const step = projection.workflow[index];
        if (step?.toolName === event.toolName && step.state === 'active') {
          stepIndex = index;
          break;
        }
      }
    }
    if (stepIndex === -1) return;
    projection.workflow = projection.workflow.map((step, index) =>
      index === stepIndex
        ? {
            ...step,
            ...(event.resultStatus && !step.resultStatus
              ? { resultStatus: event.resultStatus }
              : {}),
            trail: {
              url: event.url,
              ref: event.ref,
              riskLevel: event.riskLevel,
              code: event.code,
              navigationChanged: event.navigationChanged,
              snapshotInvalidated: event.snapshotInvalidated,
            },
          }
        : step,
    );
    return;
  }

  if (event.type === 'agent-idle') {
    const activeRun = projection.activeWorkflowRun;
    if (activeRun && (!event.runId || activeRun.runId === event.runId)) {
      const completedRun: MiaoWorkflowRun = {
        ...activeRun,
        endMessageIndex: Math.max(activeRun.userMessageIndex, messageCount() - 1),
        endedAt: event.at,
        durationMs: Math.max(0, event.at - activeRun.startedAt),
      };
      const existing = projection.workflowRuns.findIndex((run) => run.runId === completedRun.runId);
      projection.workflowRuns =
        existing === -1
          ? [...projection.workflowRuns, completedRun]
          : projection.workflowRuns.map((run, index) => (index === existing ? completedRun : run));
      projection.activeWorkflowRun = undefined;
    }
    projection.workflow = projection.workflow.map((step) =>
      step.runId === event.runId && step.state === 'active'
        ? { ...step, state: 'done', endedAt: event.at, durationMs: 0 }
        : step,
    );
  }
}
