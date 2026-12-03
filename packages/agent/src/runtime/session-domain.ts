import type { HarnessTask } from '../foundation/contracts/index';
import type { ChildWorkSettlement, ChildWorkRecovery } from './child-work-recovery';
/** Host-owned private work uses runtime sessions without teaching the kernel its domain IDs. */
export interface SessionDomain {
  has(sessionId: string): boolean;
  ids(workspaceId?: string): Promise<Set<string>>;
  assertPublic(sessionId: string): Promise<void>;
  release(sessionId: string): void;
  forget(sessionId: string): void;
  recoverReports(): Promise<void>;
  recoverTask(task: HarnessTask, settled: ChildWorkSettlement | null): ChildWorkRecovery | null;
}

export const emptySessionDomain: SessionDomain = {
  has: () => false,
  ids: async () => new Set(),
  assertPublic: async () => {},
  release: () => {},
  forget: () => {},
  recoverReports: async () => {},
  recoverTask: () => null,
};
