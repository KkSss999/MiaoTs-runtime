// Framework dependency slice; preserves legacy persisted shapes during adoption.
export interface AgentRuntimeHealth {
  pid: number;
  uptimeMs: number;
  sessions: number;
  activeRuns: number;
  memory: { rss: number; heapUsed: number; heapTotal: number };
  /** Settings the runtime is actually running with, pushed by Main. */
  scopeRoot?: string;
  /**
   * The tools a session is offered.
   *
   * Reported because "is file_write available?" was answered by inference twice and
   * inferred wrong both times: the debug panel shows the tools that were *called*, which is
   * a different question from the tools that exist, and a capability that is present but
   * unused leaves no trace anywhere else.
   *
   * The browser tools are built per session rather than registered globally, so this is
   * empty until a session has been created — the global registry alone would report a
   * toolset the model never sees.
   */
  tools?: string[];
  /**
   * Browser tool calls issued and not yet answered.
   *
   * Reported for the same reason `tools` is: nothing else shows it. The per-tool
   * audit trail is written when a call *finishes*, so a call that never does leaves
   * no record anywhere — this is the only counter that reveals one accumulating. A
   * run stuck at "Agent is working" with this above zero is a call nobody answered.
   */
  pendingToolRequests?: number;
  retry?: { maxRetries: number; maxRetryDelayMs: number };
  /** Reports degraded fallback honestly; in-memory state cannot survive restart. */
  harness?: { persistence: 'persistent' | 'memory' };
  at: number;
}
