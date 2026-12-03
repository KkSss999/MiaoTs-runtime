import type { ResultEffect, ResultFailure, ResultStatus } from '../contracts/capabilities';
import type {
  WorkspaceFileExecAssurance,
  WorkspaceFileExecInvocation,
  WorkspaceFileExecOperation,
  WorkspaceFileExecValue,
} from '../contracts/file-exec';
import type { PreparedWorkspaceFileExecPolicy } from './domain';

export interface WorkspaceFileExecDriverResult {
  status: ResultStatus;
  effect: ResultEffect;
  value?: WorkspaceFileExecValue;
  error?: ResultFailure;
  /** An unobserved live process must prevent release even if no result is available. */
  settled: boolean;
}
export interface WorkspaceFileExecDriverInvocation extends WorkspaceFileExecInvocation {
  /** Called after driver preparation, immediately before dispatching the authorized operation. */
  admit(): Promise<void>;
}
export interface WorkspaceFileExecDriver {
  prepare(
    policy: import('../contracts/file-exec').WorkspaceFileExecPolicy,
  ): Promise<PreparedWorkspaceFileExecPolicy>;
  availability(): Promise<WorkspaceFileExecAssurance>;
  run(
    environment: PreparedWorkspaceFileExecPolicy,
    operation: WorkspaceFileExecOperation,
    invocation: WorkspaceFileExecDriverInvocation,
  ): Promise<WorkspaceFileExecDriverResult>;
  drain?(operationId: string): Promise<boolean>;
}
