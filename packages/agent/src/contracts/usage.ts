/** Normalized accounting preserves the existing stored token and cost fields. */
export interface TokenUsage {
  /** Prompt tokens excluding cacheRead/cacheWrite. */
  input: number;
  /** Includes the reasoning subset. */
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
}
export interface CostUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}
export interface ModelUsage {
  tokens: TokenUsage;
  cost: CostUsage;
}
export interface SessionUsage {
  total: ModelUsage;
  lastTurn?: ModelUsage;
  contextTokens: number;
  contextWindow?: number;
  turns: number;
}
