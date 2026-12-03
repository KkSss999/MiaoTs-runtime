// Framework dependency slice; preserves legacy persisted shapes during adoption.
export type MiaoContextCause =
  | 'none'
  | 'compaction'
  | 'pruned'
  | 'system'
  | 'tools'
  | 'model-route'
  | 'image-placeholder'
  | 'unknown';

export interface MiaoContextMetrics {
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
  cause: MiaoContextCause;
  contextBreakdown: { system: number; tools: number; messages: number };
}
