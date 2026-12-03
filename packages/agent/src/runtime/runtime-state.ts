import type {
  AgentSessionId,
  MiaoAgentStatus,
  MiaoModelConfig,
} from '../foundation/contracts/index';

/** Build an initial Miao agent state. */
export function createInitialAgentState(
  sessionId: AgentSessionId,
  model: MiaoModelConfig,
  now: number = Date.now(),
): {
  sessionId: AgentSessionId;
  status: MiaoAgentStatus;
  model: MiaoModelConfig;
  updatedAt: number;
} {
  return { sessionId, status: 'idle', model, updatedAt: now };
}
