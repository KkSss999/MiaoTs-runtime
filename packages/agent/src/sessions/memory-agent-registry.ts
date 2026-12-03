import { randomUUID } from 'node:crypto';
import {
  requireIdentityName,
  requireIdentityText,
  type AgentIdentityRecord,
  type AgentIdentityRepository,
  type AgentIdentityStatus,
  type CreateAgentIdentity,
} from './agent-identity';
import type { AgentSessionStore } from './session-store';

/** In-memory identities for nonpersistent hosts. Product binding policy is injected by the host. */
export class MemoryAgentRegistry implements AgentIdentityRepository {
  private readonly workspaceDefaults = new Map<string, string>();
  private readonly agents = new Map<string, AgentIdentityRecord>();
  constructor(private readonly sessions?: AgentSessionStore) {}
  async ensureManager(workspaceId: string, name = 'Miao'): Promise<AgentIdentityRecord> {
    requireIdentityText(workspaceId, 'workspaceId');
    const existing = this.agents.get(this.workspaceDefaults.get(workspaceId) ?? '');
    if (existing) return structuredClone(existing);
    const now = Date.now();
    const manager: AgentIdentityRecord = {
      id: `ag_${randomUUID()}`,
      workspaceId,
      parentAgentId: null,
      bindingId: null,
      name: requireIdentityName(name),
      status: 'active',
      revision: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.agents.set(manager.id, manager);
    this.workspaceDefaults.set(workspaceId, manager.id);
    return structuredClone(manager);
  }
  async list(workspaceId: string): Promise<AgentIdentityRecord[]> {
    return structuredClone(
      [...this.agents.values()].filter((agent) => agent.workspaceId === workspaceId),
    );
  }
  async get(agentId: string): Promise<AgentIdentityRecord | undefined> {
    const agent = this.agents.get(agentId);
    return agent ? structuredClone(agent) : undefined;
  }
  async setStatus(
    agentId: string,
    status: AgentIdentityStatus,
    expectedRevision?: number,
  ): Promise<AgentIdentityRecord> {
    if (status !== 'active' && status !== 'paused') throw new Error('Invalid Agent status.');
    const previous = this.requireAgent(agentId);
    if (expectedRevision !== undefined && previous.revision !== expectedRevision)
      throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    const changed = { ...previous, revision: previous.revision + 1, status, updatedAt: Date.now() };
    this.agents.set(agentId, changed);
    return structuredClone(changed);
  }
  create(input: CreateAgentIdentity): AgentIdentityRecord {
    requireIdentityText(input.workspaceId, 'workspaceId');
    const parent = input.parentAgentId ? this.requireAgent(input.parentAgentId) : null;
    if (parent && parent.workspaceId !== input.workspaceId)
      throw new Error('Agent parent must belong to the same workspace.');
    const existing = input.id ? this.agents.get(input.id) : undefined;
    if (existing) {
      if (
        existing.workspaceId !== input.workspaceId ||
        existing.parentAgentId !== (parent?.id ?? null) ||
        existing.bindingId !== (input.bindingId ?? null)
      )
        throw new Error('AGENT_IDENTITY_REQUEST_CONFLICT');
      return structuredClone(existing);
    }
    if (
      input.bindingId != null &&
      [...this.agents.values()].some((agent) => agent.bindingId === input.bindingId)
    )
      throw new Error('Agent binding already exists.');
    const now = Date.now();
    const agent: AgentIdentityRecord = {
      id: input.id ?? `ag_${randomUUID()}`,
      workspaceId: input.workspaceId,
      parentAgentId: parent?.id ?? null,
      bindingId: input.bindingId ?? null,
      name: requireIdentityName(input.name),
      status: 'active',
      revision: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.agents.set(agent.id, agent);
    return structuredClone(agent);
  }
  rename(agentId: string, name: string, expectedRevision?: number): AgentIdentityRecord {
    const previous = this.requireAgent(agentId);
    if (expectedRevision !== undefined && previous.revision !== expectedRevision)
      throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    const changed = {
      ...previous,
      revision: previous.revision + 1,
      name: requireIdentityName(name),
      updatedAt: Date.now(),
    };
    this.agents.set(agentId, changed);
    return structuredClone(changed);
  }
  bind(agentId: string, bindingId: string, expectedRevision: number): AgentIdentityRecord {
    requireIdentityText(bindingId, 'bindingId');
    const previous = this.requireAgent(agentId);
    if (previous.revision !== expectedRevision) throw new Error('AGENT_IDENTITY_REVISION_CONFLICT');
    if (
      previous.parentAgentId === null ||
      previous.status !== 'active' ||
      previous.bindingId !== null ||
      [...this.agents.values()].some((agent) => agent.bindingId === bindingId)
    )
      throw new Error('AGENT_BINDING_NOT_AVAILABLE');
    const changed = {
      ...previous,
      bindingId,
      revision: previous.revision + 1,
      updatedAt: Date.now(),
    };
    this.agents.set(agentId, changed);
    return structuredClone(changed);
  }
  remove(agentId: string): { agentId: string; sessionIds: string[] } {
    this.requireAgent(agentId);
    if ([...this.agents.values()].some((agent) => agent.parentAgentId === agentId))
      throw new Error('Agent still has child identities.');
    const cleanup = this.sessions;
    if (cleanup && !cleanup.deleteByAgentSync)
      throw new Error('AGENT_IDENTITY_SESSION_CLEANUP_UNAVAILABLE');
    const sessionIds = cleanup?.deleteByAgentSync?.(agentId) ?? [];
    this.agents.delete(agentId);
    for (const [workspaceId, id] of this.workspaceDefaults)
      if (id === agentId) this.workspaceDefaults.delete(workspaceId);
    return { agentId, sessionIds };
  }
  private requireAgent(id: string): AgentIdentityRecord {
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`Agent not found: ${id}`);
    return agent;
  }
}
