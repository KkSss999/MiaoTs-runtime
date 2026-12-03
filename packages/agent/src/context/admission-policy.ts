import { requestOutputBudget } from './settings';

export interface RequestAdmission {
  contextWindow: number | null;
  outputTokens: number;
  availableInputTokens: number | null;
  pressureTokens: number;
  admitted: boolean;
}

/** A complete request tokenizer is authoritative; estimates and usage anchors remain conservative bounds. */
export function requestAdmission(input: {
  contextWindow: number;
  configuredOutput: number;
  /** A known model output limit is independent of its context window. */
  modelMaxOutput?: number;
  estimatedTokens: number;
  measuredPressure?: number;
  exactRequestTokens?: number;
}): RequestAdmission {
  const window =
    Number.isFinite(input.contextWindow) && input.contextWindow > 0 ? input.contextWindow : null;
  const exact = input.exactRequestTokens;
  const pressureTokens =
    exact !== undefined && Number.isFinite(exact) && exact >= 0
      ? exact
      : Math.max(
          input.estimatedTokens,
          input.measuredPressure !== undefined && Number.isFinite(input.measuredPressure)
            ? input.measuredPressure
            : 0,
        );
  const outputTokens = contextOutputBudget(
    input.contextWindow,
    input.configuredOutput,
    input.modelMaxOutput,
  );
  return {
    contextWindow: window,
    outputTokens,
    pressureTokens,
    availableInputTokens: window === null ? null : Math.max(0, window - outputTokens),
    admitted: window === null || pressureTokens + outputTokens <= window,
  };
}

/** One cap is shared by preparation, compaction pressure and the executing model request. */
export function contextOutputBudget(
  contextWindow: number,
  configuredOutput: number,
  modelMaxOutput?: number,
): number {
  const requested =
    Number.isFinite(configuredOutput) && configuredOutput > 0
      ? configuredOutput
      : modelMaxOutput !== undefined && Number.isFinite(modelMaxOutput) && modelMaxOutput > 0
        ? modelMaxOutput
        : 32_768;
  const bounded =
    modelMaxOutput !== undefined && Number.isFinite(modelMaxOutput) && modelMaxOutput > 0
      ? Math.min(requested, modelMaxOutput)
      : requested;
  return Math.max(1, Math.floor(requestOutputBudget(contextWindow, bounded)));
}
