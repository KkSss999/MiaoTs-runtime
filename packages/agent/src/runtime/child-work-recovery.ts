import type { HarnessTask } from '../foundation/contracts/index';

export interface ChildWorkSettlement {
  taskId: string;
  workspaceId: string;
  sessionId: string;
  agentId: string;
  storeId: string | null;
  jobId: string;
  externalTaskId: string;
  executionId: string;
  status: 'succeeded' | 'failed' | 'cancelled';
}

export interface ChildWorkHost {
  stop(taskId: string): Promise<void>;
  canUnload(taskId: string): boolean;
  settlement?(taskId: string): ChildWorkSettlement | null;
  recover?(task: HarnessTask, settled: ChildWorkSettlement | null): ChildWorkRecovery | null;
}

export interface ChildWorkRecovery {
  status: ChildWorkSettlement['status'];
  result: string;
  reportId: string;
}
