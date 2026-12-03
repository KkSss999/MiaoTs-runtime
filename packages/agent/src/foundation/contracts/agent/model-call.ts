// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { MiaoUsage } from './usage';

export type ModelCallPurpose =
  | 'chat'
  | 'summary'
  | 'workflow-plan'
  | 'text'
  | 'classification'
  | 'collect-field'
  | 'browser-target';

/** Safe metadata; reconstructable inputs are stored separately under encryption. */
export interface ModelCallRecord {
  requestId: string;
  sessionId: string;
  workspaceId: string;
  runId?: string;
  purpose: ModelCallPurpose;
  parentToolCallId?: string;
  taskId?: string;
  executionId?: string;
  requestFormatVersion?: 1;
  configurationHash?: string;
  toolSchemaHash?: string;
  projectionHash?: string;
  providerId: string;
  modelId: string;
  protocol: string;
  requestHash: string;
  startedAt: number;
  endedAt?: number;
  status: 'started' | 'succeeded' | 'failed' | 'cancelled';
  usage?: MiaoUsage;
  billedCostUsd: number | null;
  estimatedCostUsd: number | null;
  providerRequestIds: string[];
  attempts: number;
  errorCode?: string;
}
