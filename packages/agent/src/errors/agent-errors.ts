import {
  classifyAgentError,
  type AgentErrorCode,
  type MiaoAgentError,
} from '../foundation/contracts/index';

/** Error carrying an explicit Miao error code (thrown by the runtime). */
export class AgentRuntimeError extends Error {
  readonly code: AgentErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: AgentErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AgentRuntimeError';
    this.code = code;
    this.details = details;
  }
}

/** Producer proof: this invocation was refused before any durable mutation or Host dispatch. */
export class AgentRuntimeAdmissionError extends AgentRuntimeError {
  readonly effect = 'not_applied' as const;
  constructor(code: AgentErrorCode, message: string, details?: Record<string, unknown>) {
    super(code, message, details);
    this.name = 'AgentRuntimeAdmissionError';
  }
}

/** Normalise any thrown value into a MiaoAgentError. */
export function toMiaoError(error: unknown): MiaoAgentError {
  if (error instanceof AgentRuntimeError) {
    return { code: error.code, message: error.message, details: error.details };
  }
  return classifyAgentError(error);
}
