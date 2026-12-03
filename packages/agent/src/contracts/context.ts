import type { AgentMessage } from '../foundation/contracts/agent-protocol';
import type { Context, Model, Tool } from '../foundation/contracts/model-protocol';
import type { ModelUsage } from './usage';
import type { ContextModelDescriptor } from './model';
import type { RunBinding } from './identity';

/** Trust is assigned when a provider is registered, not by the content it reads. */
export type SourceTrust = 'framework' | 'host' | 'plugin' | 'user' | 'untrusted';
export interface ContextSource {
  id: string;
  version: string | number;
  trust: SourceTrust;
  uri?: string;
  contentHash?: string;
}
export type ContextContribution = { id: string; order?: number } & (
  | { kind: 'instruction'; text: string }
  | { kind: 'messages'; messages: readonly AgentMessage[] }
  /** Descriptors only: contributions cannot install executable handlers or authorize tools. */
  | { kind: 'tools'; tools: readonly Tool[] }
);
export interface ContextReadInput {
  binding: RunBinding;
  model: ContextModelDescriptor;
  signal: AbortSignal;
}
export interface ContextContributionProvider {
  id: string;
  source: ContextSource;
  order?: number;
  read(
    input: ContextReadInput,
  ): readonly ContextContribution[] | Promise<readonly ContextContribution[]>;
}
export interface ContextManifestEntry {
  providerId: string;
  source: ContextSource;
  id: string;
  kind: ContextContribution['kind'];
  contentHash: string;
}
/** Consumer-defined placement for one discovered context file. */
export type ContextAssemblyRole = 'instruction' | 'replace-base' | 'context';
export type ContextSourceDiscoveryMode = 'off' | 'root' | 'parents';
export type ContextSourceFileStatus = 'included' | 'skipped' | 'truncated' | 'error';
/** One discovered candidate, pinned with its exact retained text when included. */
export interface ContextSourceFileSnapshot {
  sourceId: string;
  rootId: string;
  relativePath: string;
  matchedName: string | null;
  assembly: ContextAssemblyRole;
  order: number;
  status: ContextSourceFileStatus;
  reason: string | null;
  contentHash: string | null;
  bytes: number | null;
  originalBytes: number | null;
  estimatedTokens: number | null;
  /** Exact pinned text; absent for skipped/error entries. */
  content?: string;
}
export interface ContextSourceRootSnapshot {
  rootId: string;
  status: 'active' | 'excluded';
  reason: string | null;
}
/** Source-level discovery outcome, including excluded roots and sources. */
export interface ContextSourceStateSnapshot {
  sourceId: string;
  rootIds: readonly string[];
  discovery: ContextSourceDiscoveryMode;
  assembly: ContextAssemblyRole;
  order: number;
  status: 'active' | 'excluded';
  reason: string | null;
  roots: readonly ContextSourceRootSnapshot[];
}
/** Task-pinned or preview file-source result. */
export interface ContextSourcesSnapshot {
  revision: string;
  sources: readonly ContextSourceStateSnapshot[];
  files: readonly ContextSourceFileSnapshot[];
}
export interface ContextBudget {
  estimatedTokens: number;
  pressureTokens: number;
  basis: 'estimate' | 'usage-anchor' | 'request-tokenizer';
  textTokenizer?: { id: string; tokens: number; exactFor: 'text' };
  requestTokenizer?: { id: string; tokens: number; exact: true };
}
/** Compaction policy exposed at the Host runtime boundary. */
export interface CompactionSettingsOverride {
  enabled?: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
  /** Optional host-selected fraction of the actual model window; defaults to 0.85. */
  triggerFraction?: number;
  /** Also compact before the current request output budget exceeds the window. */
  reserveOutputTokens?: boolean;
}
export interface CompactionPolicy extends CompactionSettingsOverride {
  modelOverrides?: Readonly<Record<string, CompactionSettingsOverride>>;
}
export type CompactionReason = 'manual' | 'threshold' | 'overflow' | 'length';
export interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
/** Shared request payload; ContextService adds adopted sources and recoverable snapshot identity. */
export interface PreparedContextRequest {
  binding: RunBinding;
  model: Model;
  context: Context;
  budget: ContextBudget;
}

export interface CompactionPressure {
  contextWindow: number;
  triggerTokens: number | null;
  requestTokensBefore: number;
  requestTokensAfter?: number;
  maxOutputTokens: number;
  keepRecentTokens: number;
}
export interface CompactionMarker {
  boundaryMessageIndex: number;
  at: number;
  requested: boolean;
  reason?: CompactionReason;
  operationId?: number;
  outcome?: 'compacted' | 'no-op' | 'failed' | 'cancelled';
  selectedStartIndex?: number;
  selectedEndIndex?: number;
  retainedStartIndex?: number;
  instructionsHash?: string;
  failureCode?: string;
  summaryUsage?: ModelUsage;
  tokensBefore: number;
  tokensAfter: number;
  summarizedMessages: number;
  elidedObservations: number;
}
export interface ContextState {
  compactions: number;
  elidedObservations: number;
  summarizedMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  summarized: boolean;
  lastCompaction?: CompactionMarker;
}
export type ContextCause =
  | 'none'
  | 'compaction'
  | 'pruned'
  | 'system'
  | 'tools'
  | 'model-route'
  | 'image-placeholder'
  | 'unknown';
export interface ContextMetrics {
  providerId: string;
  modelId: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  hitRate: number | null;
  expectedPrefixTokens: number;
  prefixHitRate: number | null;
  systemHash: string;
  toolsHash: string;
  firstChangedMessageIndex: number | null;
  cause: ContextCause;
  contextBreakdown: { system: number; tools: number; messages: number };
}
