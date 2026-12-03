/**
 * Development-only inspection surface.
 *
 * The runtime builds this object only when the Host asks for it (`AgentRuntimeOptions.devCommands`,
 * set by Main from an unpackaged build). A packaged runtime has no developer commands at all: they
 * are not part of `AGENT_COMMAND_TYPES`, `execute` has no branch for them, and `devInspection` is
 * null. The environment variable that used to gate them is not a boundary any more.
 */
export interface DevInspection {
  harness(input: DevHarnessQuery): Promise<unknown>;
  createSession(input: DevCreateSessionQuery): Promise<unknown>;
  trace(input: DevTraceQuery): Promise<unknown>;
  tool(input: DevToolQuery): Promise<unknown>;
  resetContext(input: DevResetContextQuery): Promise<unknown>;
}

export interface DevHarnessQuery {
  workspaceId: string;
  action: 'list' | 'read' | 'preview' | 'task' | 'diff' | 'check';
  kind?: 'instruction' | 'skill' | 'profile';
  id?: string;
  role?: 'workspace' | 'manager' | 'store';
  taskId?: string;
  otherTaskId?: string;
}

export interface DevCreateSessionQuery {
  workspaceId: string;
  agentId: string;
  title?: string;
}
export interface DevTraceQuery {
  workspaceId: string;
  sessionId: string;
}
export interface DevToolQuery {
  sessionId: string;
  tool: string;
  args: Record<string, unknown>;
  requestId: string;
}
export interface DevResetContextQuery {
  sessionId: string;
  workspaceId: string;
}
