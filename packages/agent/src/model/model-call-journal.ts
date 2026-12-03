import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type Models,
  type SimpleStreamOptions,
} from './native';
import { type ModelCallRecord } from '../foundation/contracts/agent/model-call';
import type { ExecutionJson } from '../foundation/contracts/execution/index';
import {
  ModelCallJournal,
  type ModelCallEntry,
  type ModelCallScope,
  type ModelCallStore,
} from '../foundation/model/journal';
import { encodeCanonicalRequestBody } from '../foundation/model/canonical';
import { hashOf } from '../foundation/model/hash';
import { normalizeUsage } from '../foundation/model/usage';
import { receiptFetch } from '../foundation/model/observe';
import {
  modelAssistantEvidence,
  modelContextToCanonical,
  modelReasoningSetting,
} from './model-codec';
import { toMiaoUsage } from '../usage/usage';
import { classifyAgentError, terminalTurnErrorCode } from '../foundation/contracts/agent/errors';

/**
 * Miao-native model calls over the single registered provider path.
 * Canonical projections are journal evidence, never a second execution path.
 */
export interface MiaoModelCallJournalOptions {
  /** Persistence owned by the Harness/Host. */
  sink?: ModelCallStore;
  /** Share an already-constructed journal (e.g. with the generic model engine). */
  journal?: ModelCallJournal;
  now?: () => number;
  enrich?: (scope: ModelCallScope) => { taskId?: string; executionId?: string };
  emit?: (record: ModelCallRecord) => void;
}

function asExecutionJson(value: unknown): ExecutionJson {
  return JSON.parse(JSON.stringify(value ?? null)) as ExecutionJson;
}

function routeOf(model: Model<Api>): { providerId: string; modelId: string; protocol: string } {
  return { providerId: model.provider, modelId: model.id, protocol: model.api };
}

export class MiaoModelCallJournal {
  readonly journal: ModelCallJournal;

  constructor(options: MiaoModelCallJournalOptions = {}) {
    this.journal =
      options.journal ??
      new ModelCallJournal({
        ...(options.sink ? { store: options.sink } : {}),
        ...(options.now ? { clock: { now: options.now } } : {}),
        ...(options.enrich ? { enrich: options.enrich } : {}),
        ...(options.emit ? { emit: options.emit } : {}),
      });
  }

  list(sessionId?: string): ModelCallRecord[] {
    return this.journal.list(sessionId);
  }

  stream(
    models: Models,
    model: Model<Api>,
    context: Context,
    options: SimpleStreamOptions,
    scope: ModelCallScope,
  ): AssistantMessageEventStream {
    return this.wrap(model, context, options, scope, (effective) =>
      models.streamSimple(model, context, effective),
    );
  }

  wrap(
    model: Model<Api>,
    context: Context,
    options: SimpleStreamOptions,
    scope: ModelCallScope,
    start: (options: SimpleStreamOptions) => AssistantMessageEventStream,
  ): AssistantMessageEventStream {
    const output = createAssistantMessageEventStream();
    const reasoning = modelReasoningSetting(options.reasoning);
    let request: ExecutionJson = null;
    let toolSchemaHash: string | undefined;
    try {
      const canonical = modelContextToCanonical(
        context,
        {
          ...(options.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
          ...(reasoning ? { reasoning } : {}),
        },
        model.input.includes('image'),
      );
      toolSchemaHash = hashOf(canonical.tools ?? []);
      request = encodeCanonicalRequestBody(canonical);
    } catch {
      // The journal codec's bounds are not model admission limits.
    }
    const entry = this.journal.begin({
      scope,
      route: routeOf(model),
      request,
      toolSchemaHash,
      configurationHash: hashOf({
        model: routeOf(model),
        options: { maxTokens: options.maxTokens ?? null },
      }),
    });
    if (request === null)
      this.journal.observe(entry, 'model.request-evidence-unavailable', {
        messageCount: context.messages.length,
      });
    void (async () => {
      let message: AssistantMessage | undefined;
      try {
        options.signal?.throwIfAborted();
        const unsupportedTransport = [
          'google-generative-ai',
          'google-vertex',
          'bedrock-converse-stream',
        ].includes(model.api);
        if (unsupportedTransport) {
          this.journal.observe(entry, 'http.capture-unavailable', {
            api: model.api,
            reason: 'adapter-does-not-support-fetch-observation',
          });
        }
        const observed = receiptFetch(
          this.journal.instrumentFetch(options.fetch ?? globalThis.fetch, entry),
          (id, cost) => {
            this.journal.addProviderRequestId(entry, id);
            if (cost !== undefined) entry.record.billedCostUsd = cost;
          },
        );
        const countedFetch: typeof fetch = (input, init) => {
          if (typeof init?.body === 'string') this.journal.appendHttpBody(entry, init.body);
          return observed(input, init);
        };
        const stream = start({
          ...options,
          ...(unsupportedTransport ? {} : { fetch: countedFetch }),
          onPayload: async (payload, routedModel) => {
            const altered = await options.onPayload?.(payload, routedModel);
            if (unsupportedTransport)
              this.journal.appendWirePayload(entry, asExecutionJson(altered ?? payload));
            return altered;
          },
        });
        for await (const event of stream) {
          if (event.type === 'done') message = event.message;
          else if (event.type === 'error') message = event.error;
          else {
            if (unsupportedTransport && 'delta' in event) {
              this.journal.observe(entry, 'model.delta', { type: event.type, delta: event.delta });
            }
            output.push(event);
          }
        }
        message ??= await stream.result();
        entry.response = modelAssistantEvidence(message);
        const usage = toMiaoUsage(message.usage);
        // The event stream rejects an empty or truncated turn as a failure; this record must
        // state the same fact or the Host sees "failed" and "succeeded" for one call.
        const terminal = terminalTurnErrorCode(message);
        this.journal.complete(entry, {
          status:
            message.stopReason === 'aborted'
              ? 'cancelled'
              : message.stopReason === 'error' || terminal
                ? 'failed'
                : 'succeeded',
          usage,
          ...(message.stopReason === 'error'
            ? { errorCode: classifyAgentError(message.errorMessage ?? '').code }
            : terminal
              ? { errorCode: terminal }
              : {}),
          estimatedCostUsd:
            model.cost.input > 0 || model.cost.output > 0 ? message.usage.cost.total : null,
          response: entry.response,
        });
        output.push(
          message.stopReason === 'error' || message.stopReason === 'aborted'
            ? { type: 'error', reason: message.stopReason, error: message }
            : {
                type: 'done',
                reason: message.stopReason === 'pending' ? 'stop' : message.stopReason,
                message,
              },
        );
      } catch (error) {
        const cancelled = options.signal?.aborted === true;
        const failure: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: cancelled ? 'aborted' : 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
          usage: message?.usage ?? {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        this.journal.complete(entry, {
          status: cancelled ? 'cancelled' : 'failed',
          errorCode: cancelled ? 'ABORTED' : 'MODEL_CALL_FAILED',
          response: modelAssistantEvidence(failure),
        });
        output.push({ type: 'error', reason: cancelled ? 'aborted' : 'error', error: failure });
      }
    })();
    return output;
  }

  /** Await journal persistence for a call (tests and shutdown paths). */
  async waitForIdle(): Promise<void> {
    await this.journal.waitForIdle();
  }

  async decision<
    T extends {
      model: string;
      usage: { inputTokens: number; outputTokens: number; cost?: number };
    },
  >(
    request: unknown,
    scope: ModelCallScope,
    route: { providerId: string; modelId: string; protocol: string },
    work: (transport: typeof fetch) => Promise<T>,
    signal?: AbortSignal,
    /** Transport override, matching the fetch the executor was given. */
    fetchImpl?: typeof fetch,
  ): Promise<T> {
    const entry = this.journal.begin({ scope, route, request: asExecutionJson(request) });
    try {
      const result = await work(this.journal.instrumentFetch(fetchImpl ?? globalThis.fetch, entry));
      entry.record.modelId = result.model;
      const failed =
        'errorMessage' in result && Boolean((result as { errorMessage?: string }).errorMessage);
      const usage = normalizeUsage({
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        inputIncludesCache: false,
        ...(result.usage.cost !== undefined ? { costUsd: result.usage.cost } : {}),
      });
      entry.response = asExecutionJson(result);
      this.journal.complete(entry, {
        status: failed ? 'failed' : 'succeeded',
        ...(failed ? { errorCode: 'PROVIDER_ERROR' } : {}),
        usage,
        billedCostUsd: result.usage.cost ?? null,
      });
      return result;
    } catch (error) {
      this.journal.complete(entry, {
        status: signal?.aborted ? 'cancelled' : 'failed',
        errorCode: signal?.aborted ? 'ABORTED' : 'DECISION_FAILED',
        response: asExecutionJson({
          error: error instanceof Error ? error.message : String(error),
        }),
      });
      throw error;
    }
  }
}

export type { ModelCallEntry, ModelCallScope };
export type ModelCallSink = ModelCallStore;
export { receiptFetch, observeModelFetch } from '../foundation/model/index';
