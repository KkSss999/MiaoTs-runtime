// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { AgentTool } from './protocol';

import { contextHash } from './hashing';

/** Shared resource ownership across sessions. Cancellation never abandons a running operation. */
export class ToolExecutionPolicy {
  private readonly tails = new Map<string, Promise<void>>();
  async run<T>(
    resource: string,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const existing = this.tails.get(resource);
    const previous = existing ?? Promise.resolve();
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => settled);
    this.tails.set(resource, tail);
    try {
      signal?.throwIfAborted();
      if (signal && existing)
        await new Promise<void>((resolve, reject) => {
          const aborted = () => {
            signal.removeEventListener('abort', aborted);
            reject(signal.reason ?? new Error('ABORTED'));
          };
          signal.addEventListener('abort', aborted, { once: true });
          void previous.then(() => {
            signal.removeEventListener('abort', aborted);
            resolve();
          });
        });
      else await previous;
      signal?.throwIfAborted();
      return await work();
    } finally {
      release();
      void tail.then(() => {
        if (this.tails.get(resource) === tail) this.tails.delete(resource);
      });
    }
  }
  bind(
    tool: AgentTool,
    owner: { workspaceId: string; agentId?: string; sessionId: string },
  ): AgentTool {
    const resource = (args: unknown): string =>
      // The parent coordinates calls. Each child independently takes its normal resource lock.
      tool.subtools
        ? `program:${owner.workspaceId}:${owner.agentId ?? owner.sessionId}`
        : (tool.executionResource?.(args) ??
          (['exec', 'file_read', 'file_write', 'file_edit'].includes(tool.name)
            ? `files:${owner.workspaceId}`
            : tool.executionMode === 'parallel'
              ? `read:${owner.workspaceId}:${owner.sessionId}:${tool.name}:${contextHash(args)}`
              : `agent:${owner.workspaceId}:${owner.agentId ?? owner.sessionId}`));
    return {
      ...tool,
      executionResource: resource,
      execute: (id, args, signal, update, invokeTool) =>
        this.run(resource(args), signal, () => tool.execute(id, args, signal, update, invokeTool)),
    };
  }
}
