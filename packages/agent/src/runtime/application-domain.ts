import type { AgentIdentityRecord } from '../sessions/agent-identity';
import type { AgentTool } from '../core';
import type {
  HarnessTask,
  HarnessOwnerRequest,
  MiaoPendingAsk,
  MiaoAgentSession,
  MiaoRunReport,
} from '../foundation/contracts/index';
import type { AskDomainAdapter } from '../tools/ask-user.tool';
import type { NeutralResourceProvider } from '../tools/neutral.tools';

/** Trusted application policy. Runtime owns execution, input, cancellation and delivery. */
export interface AgentApplicationDomain {
  continuingExclusions(workspaceId: string, agentId: string): Set<string>;
  assignedSession(session: MiaoAgentSession, owner: AgentIdentityRecord | undefined): boolean;
  assertTool(sessionId: string, name: string): void;
  allowsTool(sessionId: string, name: string): boolean;
  registered(
    session: MiaoAgentSession,
    tool: string,
    params: Record<string, unknown>,
    result: unknown,
    operationId: string,
  ): void;
  managementTools(session: MiaoAgentSession, temporary: boolean): Promise<AgentTool[]>;
  /** How a recipient labels another Miao; product wording stays in the application. */
  messageSenderLabel(sender: {
    role: 'agent' | 'temporary' | 'manager' | 'store';
    name: string | null;
    agentId: string;
  }): string;
  /** The wrapper around a message one Miao sends to another. */
  messageNotice(input: {
    role: 'agent' | 'temporary' | 'manager' | 'store';
    name: string | null;
    agentId: string;
    text: string;
    replyHint?: string;
  }): string;
  reportTools(session: MiaoAgentSession): AgentTool[];
  askDomain(session: MiaoAgentSession, runId: () => string): AskDomainAdapter;
  validateAskAnswer(request: MiaoPendingAsk | HarnessOwnerRequest, answer: string): void;
  validateAnswer(
    session: MiaoAgentSession,
    request: HarnessOwnerRequest,
    answer: string,
  ): Promise<void>;
  resources(session: MiaoAgentSession): NeutralResourceProvider | undefined;
  assertUsable(session: MiaoAgentSession, owner: AgentIdentityRecord | undefined): Promise<void>;
  assertOwner(session: MiaoAgentSession, owner: AgentIdentityRecord): Promise<void>;
  beforeResume(task: HarnessTask): void;
  resume(task: HarnessTask, session: MiaoAgentSession, notice: string): Promise<boolean>;
  report(report: MiaoRunReport): void;
  recoverReport(report: MiaoRunReport): Promise<void>;
}

export const emptyApplicationDomain: AgentApplicationDomain = {
  continuingExclusions: () => new Set(),
  assignedSession: () => false,
  assertTool: () => {},
  allowsTool: () => true,
  registered: () => {},
  managementTools: async () => [],
  reportTools: () => [],
  askDomain: () => ({}),
  validateAskAnswer: () => {},
  validateAnswer: async () => {},
  resources: () => undefined,
  messageSenderLabel: (sender) => (sender.name?.trim() || sender.agentId).slice(0, 80),
  messageNotice: (input) =>
    `Message from ${input.role} Miao (${input.name?.trim() || input.agentId}):\n${input.text}${
      input.replyHint ? `\n\n${input.replyHint}` : ''
    }`,
  assertUsable: async () => {},
  assertOwner: async () => {},
  beforeResume: () => {},
  resume: async () => false,
  report: () => {},
  recoverReport: async () => {},
};
