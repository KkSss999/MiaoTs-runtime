// Framework dependency slice; preserves legacy persisted shapes during adoption.
/**
 * Token and cost accounting.
 *
 * The runtime normalizes reported usage so the session and UI share one shape, and
 * so the context-management layer has a real token count to reason about
 * instead of a character heuristic.
 */

/** Token counts for one turn, or summed over a session. */
export interface MiaoTokenUsage {
  /** Prompt tokens not served from cache. */
  input: number;
  /** Completion tokens. Already includes `reasoning`. */
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Subset of `output`, when the provider reports a reasoning breakdown. */
  reasoning: number;
  /** Total tokens the turn leaves in the context window. */
  total: number;
}

/** USD, as reported by the provider. */
export interface MiaoCostUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/** Everything one assistant turn cost. */
export interface MiaoUsage {
  tokens: MiaoTokenUsage;
  cost: MiaoCostUsage;
}

/** Session-level accounting, carried on `MiaoAgentState`. */
export interface MiaoSessionUsage {
  /** Sum of countable chat and compaction-summary calls. */
  total: MiaoUsage;
  /** The most recent assistant turn. */
  lastTurn?: MiaoUsage;
  /**
   * Size of the transcript as the provider saw it on the most recent turn.
   *
   * This is the number context management watches: it is what `shouldCompact`
   * compares against the model's context window. It is NOT the sum of all
   * tokens ever spent, which grows without bound.
   */
  contextTokens: number;
  /** The model's context window for the most recent turn, when known. */
  contextWindow?: number;
  /** Assistant turns that reported usage. */
  turns: number;
  /** Compaction operations with usage included in `total`, but not chat `lastTurn` or context size. */
  compactionOperations?: number;
}

export function emptyTokenUsage(): MiaoTokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
}

export function emptyCostUsage(): MiaoCostUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

export function emptyUsage(): MiaoUsage {
  return { tokens: emptyTokenUsage(), cost: emptyCostUsage() };
}

export function emptySessionUsage(): MiaoSessionUsage {
  return { total: emptyUsage(), contextTokens: 0, turns: 0 };
}

/** Sum two usages field by field. */
export function addUsage(left: MiaoUsage, right: MiaoUsage): MiaoUsage {
  return {
    tokens: {
      input: left.tokens.input + right.tokens.input,
      output: left.tokens.output + right.tokens.output,
      cacheRead: left.tokens.cacheRead + right.tokens.cacheRead,
      cacheWrite: left.tokens.cacheWrite + right.tokens.cacheWrite,
      reasoning: left.tokens.reasoning + right.tokens.reasoning,
      total: left.tokens.total + right.tokens.total,
    },
    cost: {
      input: left.cost.input + right.cost.input,
      output: left.cost.output + right.cost.output,
      cacheRead: left.cost.cacheRead + right.cost.cacheRead,
      cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
      total: left.cost.total + right.cost.total,
    },
  };
}

/**
 * Tokens occupying the context after a turn.
 *
 * Uses the reported total when available, otherwise sums the token components.
 */
export function contextTokensOf(tokens: MiaoTokenUsage): number {
  return tokens.total || tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}
