import type { AgentTool } from '../core/protocol';

/** The single handler authority. Registrations are atomic and retained handlers are revocable. */
export class ToolRegistry {
  private readonly entries = new Map<string, { tool: AgentTool; active: boolean; owner: string }>();

  register(tool: AgentTool): void {
    this.registerOwned('framework', [tool]);
  }
  registerAll(tools: readonly AgentTool[]): void {
    this.registerOwned('framework', tools);
  }

  registerOwned(owner: string, tools: readonly AgentTool[]): () => void {
    if (!owner.trim() || new Set(tools.map((tool) => tool.name)).size !== tools.length)
      throw new Error('TOOL_REGISTRATION_INVALID');
    for (const tool of tools) {
      if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(tool.name) || typeof tool.execute !== 'function')
        throw new Error('TOOL_REGISTRATION_INVALID: ' + tool.name);
      if (this.entries.has(tool.name)) throw new Error('TOOL_ALREADY_REGISTERED: ' + tool.name);
    }
    const added = tools.map((source) => {
      const entry = { active: true, owner, tool: undefined as unknown as AgentTool };
      const assertActive = () => {
        if (!entry.active) throw new Error('TOOL_REGISTRATION_REVOKED: ' + source.name);
      };
      const execute = source.execute,
        prepare = source.prepareArguments,
        resource = source.executionResource;
      entry.tool = Object.freeze({
        ...source,
        execute: (...args: Parameters<AgentTool['execute']>) => {
          assertActive();
          return execute.apply(source, args);
        },
        ...(prepare
          ? {
              prepareArguments: (args: unknown) => {
                assertActive();
                return prepare.call(source, args);
              },
            }
          : {}),
        ...(resource
          ? {
              executionResource: (args: unknown) => {
                assertActive();
                return resource.call(source, args);
              },
            }
          : {}),
      });
      return entry;
    });
    for (const entry of added) this.entries.set(entry.tool.name, entry);
    return () => {
      for (const entry of added) {
        entry.active = false;
        if (this.entries.get(entry.tool.name) === entry) this.entries.delete(entry.tool.name);
      }
    };
  }

  unregister(name: string): void {
    const entry = this.entries.get(name);
    if (entry) {
      entry.active = false;
      this.entries.delete(name);
    }
  }
  get(name: string): AgentTool | undefined {
    return this.entries.get(name)?.tool;
  }
  has(name: string): boolean {
    return this.entries.has(name);
  }
  list(): AgentTool[] {
    return [...this.entries.values()].map((entry) => entry.tool);
  }
  names(): string[] {
    return [...this.entries.keys()];
  }
  clear(): void {
    for (const name of this.names()) this.unregister(name);
  }
}
