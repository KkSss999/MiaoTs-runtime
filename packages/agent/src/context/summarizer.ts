import { createCompactionSummaryMessage, convertToLlm, type AgentMessage } from '../core';
import type {
  Api,
  Model,
  Models,
  Context,
  SimpleStreamOptions,
  AssistantMessage,
} from '../model/native/index';
import {
  compactionCutPoints,
  type CompactionSummaryRequest,
  type CompactionSummaryResult,
  type Summarizer,
} from './context-manager';
import { addUsage } from '../foundation/contracts/agent/usage';
import { isCountableUsage, toMiaoUsage } from '../usage/usage';
import { estimateRequestTokens } from './request-pressure';

const SUMMARY_INSTRUCTION = `Create a concise checkpoint of the preceding conversation so another model can continue the work.
Do not continue the conversation, answer its questions, or call tools. Return only the checkpoint in the user's language.
Use these sections in order:
## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context

Capture the user's goals, corrections, constraints, permissions, decisions and their reasons, completed work, current work, blockers and ordered next steps.
Preserve exact paths, identifiers, commands and error messages needed to continue. Distinguish current facts from historical or superseded information.
Describe failed, partial and unknown effects accurately; do not invent evidence or treat an unknown effect as completed or safe to replay.
Use (none) for sections without relevant information.`;

const MAX_SUMMARY_BATCHES = 8;

/** Reuse the routed system/tools/message prefix; append only the checkpoint instruction. */
export function createSummarizer(
  models: Models,
  model: Model<Api> | ((request?: CompactionSummaryRequest) => Model<Api>),
  reserveTokens: number | ((request?: CompactionSummaryRequest) => number),
  invoke?: (
    model: Model<Api>,
    context: Context,
    options: SimpleStreamOptions,
  ) => Promise<AssistantMessage>,
  options: {
    context?: (
      messages: readonly AgentMessage[],
      signal: AbortSignal,
    ) => Context | Promise<Context>;
    sessionId?: string;
  } = {},
): Summarizer {
  return async (messages, previousSummary, signal, request): Promise<CompactionSummaryResult> => {
    signal?.throwIfAborted();
    const currentModel = typeof model === 'function' ? model(request) : model;
    const reserve = typeof reserveTokens === 'function' ? reserveTokens(request) : reserveTokens;
    if (!Number.isFinite(reserve) || reserve < 1) throw new Error('SUMMARY_TOKEN_BUDGET_INVALID');
    const knownModelCap =
      Number.isFinite(currentModel.maxTokens) && currentModel.maxTokens > 0
        ? Math.floor(currentModel.maxTokens)
        : undefined;
    if (knownModelCap !== undefined && (!Number.isSafeInteger(knownModelCap) || knownModelCap < 1))
      throw new Error('SUMMARY_MODEL_OUTPUT_LIMIT_INVALID');
    const allowance = Math.max(1, Math.floor(reserve * 0.8));
    const maxTokens = knownModelCap !== undefined ? Math.min(allowance, knownModelCap) : allowance;
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1)
      throw new Error('SUMMARY_TOKEN_BUDGET_INVALID');
    const combined = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    const details = request
      ? [
          request.details.readFiles.length
            ? `Files only read:\n${request.details.readFiles.join('\n')}`
            : '',
          request.details.modifiedFiles.length
            ? `Files modified:\n${request.details.modifiedFiles.join('\n')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n\n')
      : '';
    const partInstructions =
      request?.part === 'turn-prefix'
        ? 'This is the earlier portion of the current user-request span. Preserve the user objective and progress completed so far; later messages in the same request will remain verbatim.'
        : '';
    const makeContext = async (
      span: readonly AgentMessage[],
      previous?: string,
    ): Promise<Context> => {
      const source = previous ? [createCompactionSummaryMessage(previous, 0, 0), ...span] : span;
      const prefix = (await options.context?.(source, combined)) ?? {
        messages: convertToLlm(source),
      };
      const prompt = [
        SUMMARY_INSTRUCTION,
        previous
          ? 'Update the preceding checkpoint with the newer conversation. Keep facts that remain true, move completed work to Done, revise next steps, and remove superseded information.'
          : '',
        partInstructions,
        request?.instructions
          ? `Additional focus requested by the user:\n${request.instructions}`
          : '',
        details ? `Cumulative file operation context (preserve accurately):\n${details}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      return {
        ...prefix,
        messages: [
          ...prefix.messages,
          { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() },
        ],
      };
    };
    const targetOutput = Math.min(maxTokens, request?.route.maxOutputTokens ?? maxTokens);
    const allowanceFor = (context: Context) =>
      request
        ? Math.min(
            targetOutput,
            Math.floor(request.route.contextWindow - estimateRequestTokens(context)),
          )
        : targetOutput;
    const call =
      invoke ?? ((route, input, settings) => models.streamSimple(route, input, settings).result());
    let usage: CompactionSummaryResult['usage'];
    const failed = (failureCode: string) => ({ failureCode, ...(usage ? { usage } : {}) });
    let checkpoint = previousSummary;
    let from = 0;
    let cuts: number[] | undefined;
    for (let batch = 0; batch < MAX_SUMMARY_BATCHES; batch++) {
      signal?.throwIfAborted();
      if (combined.aborted) return failed('SUMMARY_TIMEOUT');
      let end = messages.length;
      let context = await makeContext(messages.slice(from), checkpoint);
      let output = allowanceFor(context);
      if (output < targetOutput) {
        // Find the longest fitting, tool-balanced prefix without dropping a message.
        cuts ??= compactionCutPoints(messages);
        let low = 0,
          high = cuts.length - 1;
        while (low <= high) {
          const mid = (low + high) >>> 1;
          const cut = cuts[mid]!;
          if (cut <= from) {
            low = mid + 1;
            continue;
          }
          const candidate = await makeContext(messages.slice(from, cut), checkpoint);
          const cap = allowanceFor(candidate);
          if (cap >= targetOutput) {
            low = mid + 1;
            end = cut;
            context = candidate;
            output = cap;
          } else high = mid - 1;
        }
      }
      if (!Number.isSafeInteger(output) || output < 1) return failed('SUMMARY_INPUT_TOO_LARGE');
      const result = await call(currentModel, context, {
        signal: combined,
        timeoutMs: 30_000,
        maxRetries: 0,
        maxTokens: output,
        sessionId: options.sessionId,
        ...(request
          ? {
              reasoning: currentModel.reasoning
                ? (request.route.thinkingLevel as SimpleStreamOptions['reasoning'])
                : undefined,
            }
          : {}),
      });
      const callUsage = result.usage && toMiaoUsage(result.usage);
      if (callUsage && isCountableUsage(callUsage))
        usage = usage ? addUsage(usage, callUsage) : callUsage;
      signal?.throwIfAborted();
      if (combined.aborted) return failed('SUMMARY_TIMEOUT');
      if (result.content.some((part) => part.type === 'toolCall'))
        return failed('SUMMARY_TOOL_CALL_REJECTED');
      if (result.stopReason !== 'stop') return failed('SUMMARY_INCOMPLETE');
      checkpoint = result.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (!checkpoint) return failed('SUMMARY_EMPTY');
      if (end === messages.length) return { text: checkpoint, ...(usage ? { usage } : {}) };
      from = end;
    }
    return failed('SUMMARY_BATCH_LIMIT');
  };
}
