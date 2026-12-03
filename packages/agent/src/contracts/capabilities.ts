import type { EffectReceipt } from '../foundation/contracts/result';
import type { PluginToolInvocationMetadata } from '../foundation/contracts/tool-metadata';
import type { ProcessGeneration } from './identity';

export type { EffectReceipt, PluginToolInvocationMetadata };

/** Serializable references identify an already-authorized capability; they never grant it. */
export interface CapabilityReference {
  id: string;
  version: string | number;
  grantId?: string;
  leaseId?: string;
  generation?: ProcessGeneration;
}
export interface ResourceVersionReference {
  versionId: string;
  contentHash: string;
}
export interface ResourceReference {
  resource: string;
  version?: ResourceVersionReference;
  bytes?: number;
  contentType?: string;
}
/** Retain the existing effect vocabulary and never infer no effect from an exception. */
export type ResultEffect =
  | 'observed'
  | 'committed'
  | 'selected'
  | 'queued'
  | 'not_applied'
  | 'partial'
  | 'unknown';
export type ResultStatus = 'returned' | 'failed' | 'partial' | 'unknown' | 'pending';
export interface ResultFailure {
  code: string;
  message: string;
}
/** Domain-level execution receipt projection consumed by Harness settlement policy. */
export interface ToolCallAudit {
  sessionId: string;
  runId?: string;
  toolName: string;
  toolCallId?: string;
  inputSchemaFingerprint?: string;
  plugin?: PluginToolInvocationMetadata;
  processGeneration?: ProcessGeneration;
  args: unknown;
  phase: 'before' | 'after';
  result?: unknown;
  resultStatus?: ResultStatus;
  blocked?: boolean;
  rejectionCode?: string;
  /** Set only by a process-local authority that retained the original result. */
  receiptVerified?: boolean;
  signalAborted?: boolean;
  isError?: boolean;
}
