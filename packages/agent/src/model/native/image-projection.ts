import type { ImageContent, Message, TextContent } from './types';

/** Project for one model without changing the durable transcript or its image bytes. */
export function visibleImageContent(
  content: readonly (TextContent | ImageContent)[],
  canSeeImages: boolean,
  source: 'user' | 'tool',
): (TextContent | ImageContent)[] {
  if (canSeeImages) return [...content];
  return content.map((part) =>
    part.type === 'image'
      ? {
          type: 'text',
          text:
            source === 'user'
              ? '(image omitted: model does not support images)'
              : '(tool image omitted: model does not support images)',
        }
      : part,
  );
}

export function projectMessageImages(
  messages: readonly Message[],
  canSeeImages: boolean,
): Message[] {
  if (canSeeImages) return [...messages];
  return messages.map((message) => {
    if (message.role === 'assistant' || typeof message.content === 'string') return message;
    return {
      ...message,
      content: visibleImageContent(
        message.content,
        false,
        message.role === 'toolResult' ? 'tool' : 'user',
      ),
    };
  });
}
