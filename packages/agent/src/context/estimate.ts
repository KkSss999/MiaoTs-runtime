import { estimateTokens, type AgentMessage } from '../core';

/** Conservative content estimate, not a tokenizer or provider usage measurement. */
export function estimateTextTokens(text: string): number {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  return Math.ceil((text.length - han) / 4 + han);
}
export function estimateMessageTokens(message: AgentMessage): number {
  if (!('content' in message)) {
    const summary =
      'summary' in message && typeof message.summary === 'string' ? message.summary : '';
    return estimateTokens(message) + estimateTextTokens(summary) - Math.ceil(summary.length / 4);
  }
  const text =
    typeof message.content === 'string'
      ? message.content
      : message.content
          .map((part) =>
            part.type === 'text'
              ? part.text
              : part.type === 'thinking'
                ? part.thinking
                : part.type === 'toolCall'
                  ? part.name + JSON.stringify(part.arguments)
                  : '',
          )
          .join('');
  // Retain the native structural/image estimate; avoid pricing Han text at 0.25 token/char.
  return estimateTokens(message) + estimateTextTokens(text) - Math.ceil(text.length / 4);
}
