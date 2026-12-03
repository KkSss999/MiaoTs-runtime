import type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from './native';
import type { ExecutionJson } from '../foundation/contracts/execution/index';
import { projectMessageImages } from './native/image-projection';
import {
  canonicalRequestBody,
  type CanonicalModelRequestBody,
  type ModelContentPart,
  type ModelMessage,
  type ModelSettings,
  type ModelToolDescriptor,
} from '../foundation/model/canonical';

/** Miao's durable message protocol projected into the shared canonical transport contract. */

/** Native tool schemas are plain JSON already (TypeBox); serialise defensively. */
export function modelToolDescriptors(tools: readonly Tool[] | undefined): ModelToolDescriptor[] {
  return (tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    parameters: JSON.parse(JSON.stringify(tool.parameters ?? { type: 'object' })) as ExecutionJson,
  }));
}

function textParts(content: readonly (TextContent | ImageContent)[]): ModelContentPart[] {
  const parts: ModelContentPart[] = [];
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text.length > 0) parts.push({ type: 'text', text: block.text });
    } else {
      parts.push({ type: 'image', mimeType: block.mimeType, data: block.data });
    }
  }
  // A canonical message always carries at least one part.
  return parts.length > 0 ? parts : [{ type: 'text', text: '' }];
}

function userParts(message: UserMessage): ModelContentPart[] {
  return typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : textParts(message.content);
}

function assistantParts(message: AssistantMessage): ModelContentPart[] {
  const parts: ModelContentPart[] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      if (block.text.length > 0) parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'thinking') {
      const thinking = (block as ThinkingContent).thinking;
      if (thinking.length > 0) parts.push({ type: 'reasoning', text: thinking });
    } else {
      const call = block as ToolCall;
      parts.push({
        type: 'tool-call',
        id: call.id,
        name: call.name,
        arguments: JSON.parse(JSON.stringify(call.arguments ?? {})) as ExecutionJson,
      });
    }
  }
  return parts.length > 0 ? parts : [{ type: 'text', text: '' }];
}

/**
 * One native tool result, as canonical messages.
 *
 * The canonical tool result is text-only on purpose: every provider keeps images out of a
 * tool-result slot differently, and some reject them there outright. An image a tool returned
 * therefore follows as a user message, which all three protocols carry, instead of being
 * dropped on the floor.
 */
function toolResultMessages(message: ToolResultMessage): ModelMessage[] {
  const content = textParts(message.content)
    .filter((part): part is Extract<ModelContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  const images = message.content.filter((block): block is ImageContent => block.type === 'image');
  const result: ModelMessage = {
    role: 'tool',
    toolCallId: message.toolCallId,
    parts: [
      {
        type: 'tool-result',
        callId: message.toolCallId,
        name: message.toolName,
        content: content || (images.length ? '(see attached image)' : '(no tool output)'),
        isError: message.isError,
      },
    ],
  };
  if (images.length === 0) return [result];
  return [
    result,
    {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: `The tool "${message.toolName}" returned ${images.length === 1 ? 'an image' : `${images.length} images`}. Look at it before deciding what to do next.`,
        },
        ...images.map((block): ModelContentPart => ({
          type: 'image',
          mimeType: block.mimeType,
          data: block.data,
        })),
      ],
    },
  ];
}

export function modelMessageToCanonical(message: Message): ModelMessage {
  if (message.role === 'user') return { role: 'user', parts: userParts(message) };
  if (message.role === 'assistant') return { role: 'assistant', parts: assistantParts(message) };
  return toolResultMessages(message)[0]!;
}

/** A native message can become more than one canonical message (see `toolResultMessages`). */
export function modelMessagesToCanonical(message: Message): ModelMessage[] {
  if (message.role === 'user') return [{ role: 'user', parts: userParts(message) }];
  if (message.role === 'assistant') return [{ role: 'assistant', parts: assistantParts(message) }];
  return toolResultMessages(message);
}

/** The canonical, replayable model input for one native request. */
export function modelContextToCanonical(
  context: Context,
  settings?: ModelSettings,
  canSeeImages = true,
): CanonicalModelRequestBody {
  const messages: ModelMessage[] = [];
  let pendingImages: ModelMessage[] = [];
  const flushImages = () => {
    messages.push(...pendingImages);
    pendingImages = [];
  };
  for (const message of projectMessageImages(context.messages, canSeeImages)) {
    if (message.role !== 'toolResult') flushImages();
    const converted = modelMessagesToCanonical(message);
    messages.push(converted[0]!);
    if (message.role === 'toolResult') pendingImages.push(...converted.slice(1));
    else messages.push(...converted.slice(1));
  }
  flushImages();
  return canonicalRequestBody({
    ...(context.systemPrompt ? { system: context.systemPrompt } : {}),
    messages,
    tools: modelToolDescriptors(context.tools),
    ...(settings ? { settings } : {}),
  });
}

/** The canonical record of what the model produced, stored as journal evidence. */
export function modelAssistantEvidence(message: AssistantMessage): ExecutionJson {
  return JSON.parse(
    JSON.stringify({
      role: 'assistant',
      provider: message.provider,
      model: message.model,
      ...(message.responseModel ? { responseModel: message.responseModel } : {}),
      ...(message.responseId ? { responseId: message.responseId } : {}),
      parts: assistantParts(message),
      stopReason: message.stopReason,
      ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
      usage: {
        input: message.usage.input,
        output: message.usage.output,
        cacheRead: message.usage.cacheRead,
        cacheWrite: message.usage.cacheWrite,
        ...(message.usage.reasoning !== undefined ? { reasoning: message.usage.reasoning } : {}),
        totalTokens: message.usage.totalTokens,
        cost: message.usage.cost,
      },
    }),
  ) as ExecutionJson;
}

/** Thinking level -> the canonical reasoning setting the library would choose. */
export function modelReasoningSetting(
  level: string | undefined,
): ModelSettings['reasoning'] | undefined {
  if (level === undefined || level === 'off' || level === 'none') return { mode: 'off' };
  if (level === 'low' || level === 'medium' || level === 'high')
    return { mode: 'effort', effort: level };
  return undefined;
}
