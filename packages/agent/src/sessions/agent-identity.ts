export type AgentIdentityStatus = 'active' | 'paused';

export interface AgentIdentityRecord {
  id: string;
  workspaceId: string;
  parentAgentId: string | null;
  bindingId: string | null;
  name: string;
  status: AgentIdentityStatus;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateAgentIdentity {
  /** Framework-assigned stable identity for idempotent creation, never model-selected. */
  id?: string;
  workspaceId: string;
  parentAgentId: string | null;
  name: string;
  /** Opaque host binding. Stored in the existing store_id column for compatibility. */
  bindingId?: string | null;
}

/** Agent-owned identities. Product catalogs and binding policy belong to the host. */
export interface AgentIdentityRepository {
  ensureManager(workspaceId: string, name?: string): Promise<AgentIdentityRecord>;
  list(workspaceId: string): Promise<AgentIdentityRecord[]>;
  get(agentId: string): Promise<AgentIdentityRecord | undefined>;
  setStatus(
    agentId: string,
    status: AgentIdentityStatus,
    expectedRevision?: number,
  ): Promise<AgentIdentityRecord>;
  /** Synchronous writes allow a host repository to coordinate one SQLite transaction. */
  create(input: CreateAgentIdentity): AgentIdentityRecord;
  rename(agentId: string, name: string, expectedRevision?: number): AgentIdentityRecord;
  /** Assign an opaque Host binding exactly once, with a revision check. */
  bind(agentId: string, bindingId: string, expectedRevision: number): AgentIdentityRecord;
  /** Caller must stop and settle execution first. Reports and execution history are retained. */
  remove(agentId: string): { agentId: string; sessionIds: string[] };
}

export function requireIdentityName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 120) throw new Error('Name must be 1 to 120 characters.');
  return name;
}
export function requireIdentityText(value: string, field: string): void {
  if (!value.trim()) throw new Error(`${field} is required.`);
}
