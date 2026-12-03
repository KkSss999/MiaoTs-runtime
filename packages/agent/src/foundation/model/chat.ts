// Framework dependency slice; preserves legacy persisted shapes during adoption.
import {
  canonicalRequestBody,
  textMessage,
  type CanonicalModelCompletion,
  type ModelReasoningSetting,
  type ModelMessage,
} from './canonical';

import type { ModelCallScope } from './journal';

import type { ModelSystem } from './model-system';

import type { ModelTransportPort } from './transport';

/**
 * Plain chat completions over the canonical engine.
 *
 * This is the narrow surface the executor and the provider smoke scripts use:
 * text messages in, streamed text and reasoning out. Tool calls stay on the
 * canonical codec; this client is not a second tool path.
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
}

export interface ChatDelta {
  content?: string;
  reasoning?: string;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
}

export interface ChatStreamResult {
  model: string;
  text: string;
  reasoning: string;
  usage?: ChatUsage;
  chunks: number;
  errorMessage?: string;
}

export interface ChatStreamOptions {
  model: string;
  messages: ChatMessage[];
  /** Reasoning effort, when the caller opts in. */
  effort?: 'low' | 'medium' | 'high';
  /**
   * Whether to let the model think.
   *
   * Defaults to `false`, matching the model library: a reasoning-capable model
   * must not silently spend tokens and latency on thinking during ordinary work.
   */
  reasoning?: boolean;
  signal?: AbortSignal;
  onDelta?: (delta: ChatDelta) => void;
  transport?: ModelTransportPort;
  scope?: ModelCallScope;
}

export interface ChatClient {
  streamChat(options: ChatStreamOptions): Promise<ChatStreamResult>;
}

export interface ChatClientOptions {
  system: ModelSystem;
  providerId: string;
}

function reasoningSetting(options: ChatStreamOptions): ModelReasoningSetting | undefined {
  if (options.reasoning !== true) return { mode: 'off' };
  return options.effort ? { mode: 'effort', effort: options.effort } : undefined;
}

export function toCanonicalMessages(messages: readonly ChatMessage[]): {
  system?: string;
  messages: ModelMessage[];
} {
  const system: string[] = [];
  const converted: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      system.push(message.content);
      continue;
    }
    if (message.role === 'tool') {
      converted.push({
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            callId: message.toolCallId ?? 'chat-tool',
            name: 'tool',
            content: message.content,
          },
        ],
        ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
      });
      continue;
    }
    converted.push(textMessage(message.role, message.content));
  }
  return { ...(system.length > 0 ? { system: system.join('\n\n') } : {}), messages: converted };
}

export function chatUsageOf(completion: CanonicalModelCompletion): ChatUsage | undefined {
  const usage = completion.usage;
  if (usage.inputTokens + usage.outputTokens === 0) return undefined;
  return {
    promptTokens: usage.inputTokens,
    completionTokens: usage.outputTokens,
    totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
  };
}

export function createChatClient(options: ChatClientOptions): ChatClient {
  return {
    async streamChat(input) {
      const converted = toCanonicalMessages(input.messages);
      const reasoning = reasoningSetting(input);
      let streamed = 0;
      try {
        const result = await options.system.stream(
          {
            providerId: options.providerId,
            modelId: input.model,
            body: canonicalRequestBody({
              messages: converted.messages,
              ...(converted.system ? { system: converted.system } : {}),
              ...(reasoning ? { settings: { reasoning } } : {}),
            }),
            ...(input.scope ? { scope: input.scope } : {}),
            ...(input.transport ? { transport: input.transport } : {}),
          },
          {
            ...(input.signal ? { signal: input.signal } : {}),
            onChunk: (chunk) => {
              if (chunk.type === 'text-delta') {
                streamed += 1;
                input.onDelta?.({ content: chunk.text });
              } else if (chunk.type === 'reasoning-delta') {
                streamed += 1;
                input.onDelta?.({ reasoning: chunk.text });
              }
            },
          },
        );
        return {
          model: input.model,
          text: result.completion.text,
          reasoning: result.completion.reasoning,
          ...(chatUsageOf(result.completion) ? { usage: chatUsageOf(result.completion)! } : {}),
          chunks: result.chunks,
        };
      } catch (error) {
        const partial = error as { completion?: CanonicalModelCompletion; message?: string };
        if (partial.completion) {
          return {
            model: input.model,
            text: partial.completion.text,
            reasoning: partial.completion.reasoning,
            ...(chatUsageOf(partial.completion) ? { usage: chatUsageOf(partial.completion)! } : {}),
            chunks: streamed,
            errorMessage: partial.completion.errorMessage ?? partial.message ?? 'model call failed',
          };
        }
        throw error;
      }
    },
  };
}
