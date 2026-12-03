// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { InlineResultRef } from './inline-result';

import type { AgentSessionId, AgentRunId } from './ids';

import type { MiaoAgentError } from './errors';

import type { MiaoAgentState, MiaoCompactionPressure } from './state';

import type { AgentImage } from './image';

import type { MiaoUsage } from './usage';

import type { HarnessOwnerRequest, HarnessTask } from './harness';

import type { AgentReportContent } from './report-content';

/**
 * One auditable Browser-Tool hop.
 *
 * Emitted by the Main-process Tool Request Router for every browser tool call.
 * Sensitive argument values are redacted before this is emitted.
 */
export interface MiaoBrowserToolTrail {
  resultStatus?: import('../atomic-results').AtomicStatus;
  resultValid?: boolean;
  resultSchemaId?: string;
  type: 'browser-tool';
  at: number;
  sessionId: AgentSessionId;
  runId: AgentRunId;
  requestId: string;
  toolName: string;
  toolCallId?: string;
  riskLevel: 'read' | 'navigation' | 'write' | 'destructive';
  tabId?: string;
  snapshotId?: string;
  /** The observation-local ref the tool acted on. */
  ref?: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  ok: boolean;
  code?: string;
  message?: string;
  /** True when the action was followed by a document/navigation change. */
  snapshotInvalidated?: boolean;
  navigationChanged?: boolean;
  url?: string;
  /** Host-captured, redacted page/target semantics, never a reusable DOM id. */
  beforeUrl?: string;
  pageTitle?: string;
  semanticTarget?: string;
  targetIdentity?: {
    stability: 'unique_name' | 'container' | 'position' | 'unnamed';
    verified: boolean;
  };
  /**
   * What a write did, as far as the Host can prove: `confirmed` (the tool's atomic receipt
   * settles it), `none` (rejected before anything reached the page), `unknown` (sent, outcome not
   * established). null for a read tool.
   */
  effect?: 'confirmed' | 'none' | 'unknown' | null;
  /** Redacted view of the tool arguments (never contains secrets). */
  args?: Record<string, unknown>;
}

/**
 * The ONLY agent event shape the Renderer / Main ever sees.
 *
 * The event adapter translates runtime events into these serializable values.
 */
export type MiaoAgentEvent = MiaoAgentEventPayload & {
  taskId?: string;
  executionId?: string;
  parentTaskId?: string;
};

type MiaoAgentEventPayload =
  | ({ type: 'model-call'; at: number } & import('./model-call').ModelCallRecord)
  | ({
      type: 'context-metrics';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
    } & import('./context').MiaoContextMetrics)
  | {
      type: 'context-prefix-changed';
      at: number;
      sessionId: AgentSessionId;
      reason: 'tools' | 'identity' | 'skills';
      systemHash: string;
      toolsHash: string;
    }
  | {
      type: 'context-pruned';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      observations: number;
      images: number;
    }
  | {
      type: 'owner-request';
      at: number;
      sessionId: string;
      runId: string;
      request: HarnessOwnerRequest;
    }
  | { type: 'harness-task'; at: number; task: HarnessTask }
  | { type: 'agent-started'; at: number; sessionId: AgentSessionId; runId: AgentRunId }
  | {
      /** Accepted user input, emitted before the Agent starts this turn. */
      type: 'user-message';
      at: number;
      sessionId: AgentSessionId;
      text: string;
      images?: AgentImage[];
      /** How it reached the agent: a new turn, a steer into the running turn, or a queued turn starting. Absent means `prompt`. */
      delivery?: 'prompt' | 'steer' | 'queue' | 'interrupt';
      source?: 'owner' | 'host' | 'agent';
      sender?: import('./input-queue').AgentInputSender;
      ownerAnswer?: import('./input-queue').AgentOwnerAnswer;
      /** The input id from `input.send`, so the renderer can replace its pending copy. */
      inputId?: string;
      /** For steer: the run it landed in. */
      runId?: AgentRunId;
    }
  | {
      /** A session's queue or pending steers changed. Carries the whole state; the renderer replaces its copy. */
      type: 'input-state';
      at: number;
      sessionId: AgentSessionId;
      state: import('./input-queue').AgentInputState;
    }
  | {
      type: 'text-delta';
      at: number;
      /** Provider message timestamp, distinct from this delta's delivery time. */
      sentAt?: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      delta: string;
    }
  | {
      type: 'thinking-delta';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      delta: string;
    }
  | {
      type: 'tool-started';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      toolCallId: string;
      toolName: string;
      args: unknown;
    }
  | {
      type: 'tool-progress';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      toolCallId: string;
      toolName: string;
      partial: unknown;
    }
  | {
      type: 'tool-completed';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      toolCallId: string;
      toolName: string;
      result: unknown;
      durationMs: number;
    }
  | {
      type: 'tool-failed';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      toolCallId: string;
      toolName: string;
      error: MiaoAgentError;
      durationMs: number;
    }
  | {
      /** One assistant tool-call batch has finished; render it before the next model reply. */
      type: 'tool-batch-completed';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      toolCallIds: string[];
    }
  | {
      type: 'inline-result-published';
      at: number;
      sessionId: AgentSessionId;
      result: InlineResultRef;
      summary: string;
    }
  | {
      type: 'message-completed';
      at: number;
      /** Provider message timestamp, retained across live display and restore. */
      sentAt?: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      role: string;
      text: string;
      /** What this turn cost, when the provider reported it. */
      usage?: MiaoUsage;
      /**
       * Why the turn ended, as the provider reported it.
       *
       * `stop` means the model chose to finish; `length` means it was cut off; `toolUse` means it
       * asked for a tool. Recorded because a run that ends with the work unfinished is otherwise
       * indistinguishable from one that ended properly, and the difference between "the model
       * stopped" and "the model was truncated" is the difference between a prompt problem and a
       * configuration one.
       */
      stopReason?: string;
    }
  | {
      /**
       * History is being folded into a summary, and that takes a model call.
       *
       * Emitted so the wait is *shown*. A compaction can run for seconds and it
       * replaces part of the conversation, so a panel that said nothing would look
       * like a stall and the change to the transcript would arrive unexplained.
       * Paired with `context-compacted`; a run may never see one without the other.
       */
      type: 'context-compacting';
      pressure?: MiaoCompactionPressure;
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      operationId?: number;
      reason?: import('../../../contracts/context').CompactionReason;
      instructionsHash?: string;
    }
  | {
      type: 'context-compacted';
      pressure?: MiaoCompactionPressure;
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      /** Estimated context tokens before and after the transform. */
      tokensBefore: number;
      tokensAfter: number;
      /** Messages replaced by the summary. */
      summarizedMessages: number;
      /** Stale observations shortened in the same transform. */
      elidedObservations: number;
      /** Length of the summary now standing in for earlier history. */
      summaryChars: number;
      /** First raw transcript message left outside the newly saved summary. */
      boundaryMessageIndex?: number;
      /** True when a person explicitly requested this compact. */
      requested: boolean;
      operationId?: number;
      reason?: import('../../../contracts/context').CompactionReason;
      outcome?: 'compacted' | 'no-op' | 'failed' | 'cancelled';
      selectedStartIndex?: number;
      selectedEndIndex?: number;
      retainedStartIndex?: number;
      instructionsHash?: string;
      failureCode?: string;
      summaryUsage?: import('../../../contracts/usage').ModelUsage;
    }
  | {
      /** Explicit, unverified finding submitted by an Agent tool call. */
      type: 'agent-report';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      reportId: string;
      title: string;
      detail: string;
      reportContent?: AgentReportContent;
      category: string;
      priority: 'urgent' | 'normal' | 'info';
      evidence: string;
      /** Stable business subject, such as a SKU, order or operation, not a tool call id. */
      subject?: string;
      actionRequired?: boolean;
      impact?: string;
      nextAction?: string;
    }
  | {
      /** Durable delegated-run report is available to the manager and the UI. */
      type: 'agent-run-report';
      at: number;
      workspaceId: string;
      agentId: string;
      requestedByAgentId?: string;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      status: 'succeeded' | 'failed' | 'cancelled';
      summary: string;
      needsReview: boolean;
    }
  | {
      /** Completion of a task-scoped temporary Agent. The Session is a private execution surface,
       * not a durable Agent/Dock identity; Main may persist this report under the parent Task. */
      type: 'temporary-task-report';
      at: number;
      workspaceId: string;
      agentId: string;
      parentTaskId: string;
      taskId: string;
      sessionId: AgentSessionId;
      status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
      summary: string;
      needsReview: boolean;
    }
  | {
      /** Main releases native browser tabs after the Runtime commits child deletion. */
      type: 'agent-deleted';
      at: number;
      workspaceId: string;
      agentIds: string[];
    }
  | { type: 'agent-aborted'; at: number; sessionId: AgentSessionId; runId: AgentRunId }
  | {
      type: 'agent-failed';
      at: number;
      sessionId: AgentSessionId;
      runId: AgentRunId;
      error: MiaoAgentError;
    }
  | {
      type: 'agent-idle';
      at: number;
      sessionId: AgentSessionId;
      runId?: AgentRunId;
      state: MiaoAgentState;
    }
  | { type: 'session-state'; at: number; sessionId: AgentSessionId; state: MiaoAgentState }
  /** A Session and everything recorded for it was erased. */
  | { type: 'session-deleted'; at: number; workspaceId: string; sessionId: AgentSessionId }
  | {
      type: 'runtime-status';
      at: number;
      status: 'starting' | 'ready' | 'unavailable' | 'stopped';
      restartCount?: number;
      error?: MiaoAgentError;
    }
  | MiaoBrowserToolTrail;
