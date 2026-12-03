import type { AgentTool } from '../core';
import type { MiaoAgentSession } from '../foundation/contracts/index';
import { createContextResultReader } from '../context/result-reader';
import type { ContextResultStore } from '../context/spill';

interface SessionToolsPorts {
  roleTools(session: MiaoAgentSession, runId: () => string): AgentTool[];
  canSeeImages(session: MiaoAgentSession): boolean;
  resultStore?(session: MiaoAgentSession): ContextResultStore | undefined;
}

/** Computes session-owned tools; host capabilities enter through plugins. */
export class SessionTools {
  private offeredNames: string[] = [];
  constructor(private readonly port: SessionToolsPorts) {}
  names(): readonly string[] {
    return this.offeredNames;
  }
  forSession(record: MiaoAgentSession, getRunId: () => string): AgentTool[] {
    const tools = this.port.roleTools(record, getRunId);
    const store = this.port.resultStore?.(record);
    if (store?.recoveryAvailable)
      tools.push(
        createContextResultReader(store, { images: () => this.port.canSeeImages(record) }),
      );
    this.offeredNames = tools.map((tool) => tool.name);
    return tools;
  }
}
