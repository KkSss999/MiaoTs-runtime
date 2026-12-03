import {
  createAssistantMessageEventStream,
  type Api,
  type Model,
  type Context,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type SimpleStreamOptions,
} from '../model/native/index';
import { convertToLlm } from '../core';
import { classifyAgentError } from '../foundation/contracts/agent/errors';
import { AgentRuntimeError } from '../errors/agent-errors';
import type { ContextManager } from './context-manager';
import { estimateRequestTokens } from './request-pressure';
import { requestAdmission } from './admission-policy';

export function requestTokens(context: Context): number {
  return estimateRequestTokens(context);
}

/** Guard the local request budget while leaving provider overflow recovery to the owning Agent loop. */
export function guardContextRequest(
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  start: (context: Context) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
  pressure?: (context: Context) => number,
  exactPressure?: (context: Context) => number | undefined,
): AssistantMessageEventStream {
  return recoverContextOverflow(
    model,
    context,
    options,
    undefined,
    () => [],
    start,
    pressure,
    undefined,
    exactPressure,
  );
}

/** Refuse a request that cannot fit; estimates never claim an exact tokenizer count. */
export function admitRequest(
  model: Model<Api>,
  context: Context,
  configuredOutput: number,
  measuredPressure?: number,
  exactRequestTokens?: number,
): void {
  const decision = requestAdmission({
    contextWindow: model.contextWindow,
    configuredOutput,
    estimatedTokens: requestTokens(context),
    measuredPressure,
    exactRequestTokens,
  });
  if (!decision.admitted)
    throw new AgentRuntimeError(
      'CONTEXT_TOO_LARGE',
      'The projected request and output allowance exceed the model window',
    );
}

/** Retry a context-overflow response once, only after a real projection reduction. */
export function recoverContextOverflow(
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  manager: ContextManager | undefined,
  raw: () => import('../core').AgentMessage[],
  start: (context: Context) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
  pressure?: (context: Context) => number,
  reprepare?: () => Promise<Context>,
  exactPressure?: (context: Context) => number | undefined,
): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  void (async () => {
    let current = context;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        admitRequest(
          model,
          current,
          options.maxTokens ?? model.maxTokens,
          pressure?.(current),
          exactPressure?.(current),
        );
        const stream = await start(current);
        let retry = false;
        let visible = false;
        let initial: AssistantMessageEvent | undefined;
        for await (const event of stream) {
          if (event.type === 'start') {
            initial = event;
            continue;
          }
          if (
            event.type === 'error' &&
            (manager || reprepare) &&
            !visible &&
            attempt === 0 &&
            !options.signal?.aborted &&
            classifyAgentError(new Error(event.error.errorMessage ?? '')).code ===
              'CONTEXT_TOO_LARGE'
          ) {
            const before = requestTokens(current);
            let reduced: Context;
            if (reprepare) reduced = await reprepare();
            else {
              manager!.compactNow();
              const messages = await manager!.transform(raw(), options.signal);
              reduced = { ...current, messages: convertToLlm(messages) };
            }
            if (requestTokens(reduced) < before) {
              current = reduced;
              retry = true;
              break;
            }
          }
          if (initial) {
            output.push(initial);
            initial = undefined;
          }
          visible = true;
          output.push(event);
        }
        if (!retry) return;
      }
    } catch (error) {
      output.push({
        type: 'error',
        reason: options.signal?.aborted ? 'aborted' : 'error',
        error: {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: options.signal?.aborted ? 'aborted' : 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      });
    }
  })();
  return output;
}
