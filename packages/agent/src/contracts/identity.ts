/** Stable identities; adapters preserve existing IDs rather than generating aliases. */
export type WorkspaceId = string;
export type AgentId = string;
export type SessionId = string;
export type TaskId = string;
export type ExecutionId = string;
export type ProcessGeneration = string | number;

/** A Context request can exist before a Task/Execution attempt is allocated. */
export interface RunBinding {
  workspaceId: WorkspaceId;
  /** Null is an explicitly unbound Session, never a synthesized Agent identity. */
  agentId: AgentId | null;
  sessionId: SessionId;
  taskId?: TaskId | null;
  executionId?: ExecutionId | null;
  generation?: ProcessGeneration;
}
