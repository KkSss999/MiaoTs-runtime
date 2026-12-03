import { estimateMessageTokens, estimateTextTokens } from './estimate';
import type { Context, Message, AssistantMessage } from '../model/native/index';
import type { ContextCause, ContextMetrics, ModelUsage } from '../contracts';
import { contextHash, toolsFingerprint } from './fingerprint';
import { RequestPressureMeter, type RequestRoute } from './request-pressure';

function messageHash(message: Message): string {
  // Usage, timestamp and stop reason are local accounting, not prompt content.
  const { role, content } = message;
  return contextHash({
    role,
    content,
    ...(role === 'toolResult'
      ? {
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          isError: message.isError,
        }
      : {}),
  });
}
interface RequestFingerprint {
  routeHash?: string;
  systemHash: string;
  toolsHash: string;
  messages: string[];
  breakdown: ContextMetrics['contextBreakdown'];
}
export class ContextMetricsTracker {
  private readonly pressureMeter = new RequestPressureMeter();
  measure(context: Context, route?: RequestRoute) {
    return this.pressureMeter.measure(context, route);
  }
  private previous?: RequestFingerprint;
  private expectedPrefixTokens = 0;
  private current?: RequestFingerprint;
  private cause: ContextCause = 'none';
  private pending: ContextCause = 'none';
  private changed: number | null = null;
  mark(cause: 'compaction' | 'pruned' | 'image-placeholder'): void {
    if (this.pending !== 'compaction') this.pending = cause;
  }
  reset(): void {
    this.pressureMeter.reset();
    this.previous = undefined;
    this.current = undefined;
    this.expectedPrefixTokens = 0;
    this.pending = 'none';
    this.cause = 'none';
    this.changed = null;
  }
  begin(
    context: Context,
    route?: {
      providerId: string;
      modelId: string;
      api?: string;
      maxTokens?: number;
      reasoning?: unknown;
    },
  ): void {
    this.pressureMeter.begin(context, route);
    const current: RequestFingerprint = {
      ...(route ? { routeHash: contextHash(route) } : {}),
      systemHash: contextHash(context.systemPrompt ?? ''),
      toolsHash: toolsFingerprint(context.tools ?? []),
      messages: context.messages.map(messageHash),
      breakdown: {
        system: estimateTextTokens(context.systemPrompt ?? ''),
        tools: estimateTextTokens(JSON.stringify(context.tools ?? [])),
        messages: context.messages.reduce(
          (sum, message) => sum + estimateMessageTokens(message),
          0,
        ),
      },
    };
    const previous = this.previous;
    this.changed = previous
      ? previous.messages.findIndex((hash, index) => current.messages[index] !== hash)
      : -1;
    if (this.changed === -1) this.changed = null;
    const routeChanged = previous && previous.routeHash !== current.routeHash;
    if (routeChanged) this.expectedPrefixTokens = 0;
    this.cause = !previous
      ? 'none'
      : routeChanged
        ? 'model-route'
        : previous.toolsHash !== current.toolsHash
          ? 'tools'
          : previous.systemHash !== current.systemHash
            ? 'system'
            : this.changed === null
              ? 'none'
              : this.pending !== 'none'
                ? this.pending
                : 'unknown';
    this.pending = 'none';
    this.current = current;
  }
  complete(
    usage: ModelUsage,
    response: AssistantMessage,
    providerId: string,
    modelId: string,
  ): ContextMetrics | undefined {
    if (!this.current) return undefined;
    this.pressureMeter.complete(usage, response);
    const { input, cacheRead, cacheWrite, output } = usage.tokens;
    const prompt = input + cacheRead + cacheWrite;
    const metrics: ContextMetrics = {
      providerId,
      modelId,
      inputTokens: input,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
      hitRate: prompt > 0 ? cacheRead / prompt : null,
      expectedPrefixTokens: this.expectedPrefixTokens,
      prefixHitRate:
        prompt > 0 && this.expectedPrefixTokens > 0
          ? Math.min(cacheRead, this.expectedPrefixTokens) / this.expectedPrefixTokens
          : null,
      systemHash: this.current.systemHash,
      toolsHash: this.current.toolsHash,
      firstChangedMessageIndex: this.changed,
      cause: this.cause,
      contextBreakdown: this.current.breakdown,
    };
    const accepted = response.stopReason !== 'error' && response.stopReason !== 'aborted';
    this.previous = {
      ...this.current,
      messages: accepted
        ? [...this.current.messages, messageHash(response)]
        : [...this.current.messages],
    };
    this.expectedPrefixTokens = accepted ? prompt + output : 0;
    this.current = undefined;
    return metrics;
  }
}
