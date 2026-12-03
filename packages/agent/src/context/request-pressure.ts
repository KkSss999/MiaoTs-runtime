import type { Context, Message, AssistantMessage } from '../model/native/index';
import type { ModelUsage } from '../contracts';
import { estimateMessageTokens, estimateTextTokens } from './estimate';
import { contextHash, toolsFingerprint } from './fingerprint';

export interface RequestRoute {
  providerId: string;
  modelId: string;
  api?: string;
  maxTokens?: number;
  reasoning?: unknown;
}
export interface RequestPressure {
  estimatedTokens: number;
  pressureTokens: number;
  basis: 'estimate' | 'usage-anchor';
}
interface Fingerprint {
  route: string;
  system: string;
  tools: string;
  messages: string[];
  estimate: number;
}
/** One walk of a projection. Callers that measure and then begin a request share it. */
export type RequestFingerprint = Fingerprint;

export function estimateRequestTokens(context: Context): number {
  return (
    estimateTextTokens(context.systemPrompt ?? '') +
    estimateTextTokens(
      JSON.stringify(
        context.tools?.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters,
        })) ?? [],
      ),
    ) +
    context.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
  );
}
function messageHash(message: Message): string {
  return contextHash({
    role: message.role,
    content: message.content,
    ...(message.role === 'toolResult'
      ? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError }
      : {}),
  });
}
function fingerprint(context: Context, route?: RequestRoute): Fingerprint {
  return {
    route: contextHash(route ?? null),
    system: contextHash(context.systemPrompt ?? ''),
    tools: toolsFingerprint(context.tools ?? []),
    messages: context.messages.map(messageHash),
    estimate: estimateRequestTokens(context),
  };
}

/** A successful provider request anchors only its unchanged route and append-only projection. */
export class RequestPressureMeter {
  private pending?: Fingerprint;
  private anchor?: Fingerprint & { actualTokens: number };
  reset(): void {
    this.pending = undefined;
    this.anchor = undefined;
  }
  /**
   * Serialize one projection: per-message identity hashes plus the request estimate.
   *
   * This is the expensive part of a measurement, and a preparation needs the same projection
   * measured for its budget and recorded for the next usage anchor, so it is computed once.
   */
  fingerprintOf(context: Context, route?: RequestRoute): RequestFingerprint {
    return fingerprint(context, route);
  }
  begin(context: Context, route?: RequestRoute): void {
    this.pending = fingerprint(context, route);
  }
  beginWith(current: RequestFingerprint): void {
    this.pending = current;
  }
  /** Public measurement: one walk of this projection, against the usage anchor if compatible. */
  measure(context: Context, route?: RequestRoute): RequestPressure {
    return this.measureFingerprint(this.fingerprintOf(context, route));
  }
  /** Measure a projection that was already walked for another purpose. */
  measureFingerprint(current: RequestFingerprint): RequestPressure {
    const anchor = this.anchor;
    const compatible =
      anchor &&
      anchor.route === current.route &&
      anchor.system === current.system &&
      anchor.tools === current.tools &&
      current.messages.length >= anchor.messages.length &&
      anchor.messages.every((hash, index) => current.messages[index] === hash);
    return {
      estimatedTokens: current.estimate,
      pressureTokens: compatible
        ? Math.max(
            current.estimate,
            anchor.actualTokens + Math.max(0, current.estimate - anchor.estimate),
          )
        : current.estimate,
      basis: compatible ? 'usage-anchor' : 'estimate',
    };
  }
  complete(usage: ModelUsage, response: AssistantMessage): void {
    const pending = this.pending;
    this.pending = undefined;
    const prompt = usage.tokens.input + usage.tokens.cacheRead + usage.tokens.cacheWrite;
    if (
      !pending ||
      response.stopReason === 'error' ||
      response.stopReason === 'aborted' ||
      !Number.isFinite(prompt) ||
      prompt <= 0 ||
      !Number.isFinite(usage.tokens.output) ||
      usage.tokens.output < 0
    ) {
      this.anchor = undefined;
      return;
    }
    this.anchor = {
      ...pending,
      messages: [...pending.messages, messageHash(response)],
      estimate: pending.estimate + estimateMessageTokens(response),
      actualTokens: prompt + usage.tokens.output,
    };
  }
}
