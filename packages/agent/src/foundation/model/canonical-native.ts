import type {
  AssistantMessage,
  Context,
  Message,
  Model,
  ToolCall,
  ToolResultMessage,
  Usage,
} from '../contracts/model-protocol';
import type {
  CanonicalModelCompletion,
  CanonicalModelRequestBody,
  CanonicalUsageWire,
  ModelProtocol,
} from './canonical';
import { ModelCallError } from './errors';

const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
function invalid(message: string): never {
  throw new ModelCallError('MODEL_REQUEST_INVALID', message);
}
/** Every canonical part is either represented or explicitly rejected before dispatch. */
export function canonicalContext(body: CanonicalModelRequestBody, model: Model): Context {
  const system: string[] = [],
    messages: Message[] = [],
    names = new Map<string, string>();
  for (const message of body.messages) {
    if (message.role === 'system') {
      system.push(
        message.parts
          .map((part) =>
            part.type === 'text' ? part.text : invalid('System content must be text.'),
          )
          .join('\n'),
      );
      continue;
    }
    if (message.role === 'assistant') {
      const content: AssistantMessage['content'] = message.parts.map((part) => {
        if (part.type === 'text') return { type: 'text', text: part.text };
        if (part.type === 'reasoning') return { type: 'thinking', thinking: part.text };
        if (part.type === 'tool-call') {
          if (
            !part.arguments ||
            typeof part.arguments !== 'object' ||
            Array.isArray(part.arguments)
          )
            invalid('Tool arguments must be a JSON object.');
          names.set(part.id, part.name);
          return {
            type: 'toolCall',
            id: part.id,
            name: part.name,
            arguments: part.arguments as Record<string, unknown>,
          };
        }
        return invalid(
          'The native assistant protocol cannot represent this canonical content part.',
        );
      });
      messages.push({
        role: 'assistant',
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: emptyUsage(),
        stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
        timestamp: 0,
      });
      continue;
    }
    if (message.role === 'user') {
      const content = message.parts.map((part) => {
        if (part.type === 'text') return { type: 'text' as const, text: part.text };
        if (part.type === 'image')
          return { type: 'image' as const, data: part.data, mimeType: part.mimeType };
        return invalid(
          'User content must be text or an image; reasoning and tool results need their actual roles.',
        );
      });
      messages.push({ role: 'user', content, timestamp: 0 });
      continue;
    }
    const results: ToolResultMessage[] = [];
    let current: ToolResultMessage | undefined;
    for (const part of message.parts) {
      if (part.type === 'tool-result') {
        current = {
          role: 'toolResult',
          toolCallId: part.callId,
          toolName: part.name,
          content: [{ type: 'text', text: part.content }],
          isError: part.isError ?? false,
          timestamp: 0,
        };
        results.push(current);
      } else {
        if (!current) {
          const id = message.toolCallId;
          if (!id || !names.has(id))
            invalid('A tool message needs the exact preceding tool call identity.');
          current = {
            role: 'toolResult',
            toolCallId: id,
            toolName: names.get(id)!,
            content: [],
            isError: false,
            timestamp: 0,
          };
          results.push(current);
        }
        if (part.type === 'text') current.content.push({ type: 'text', text: part.text });
        else if (part.type === 'image')
          current.content.push({ type: 'image', data: part.data, mimeType: part.mimeType });
        else invalid('A tool result cannot carry assistant reasoning or new tool calls.');
      }
    }
    if (message.toolCallId && results.some((result) => result.toolCallId !== message.toolCallId))
      invalid('Tool result identities disagree.');
    messages.push(...results);
  }
  const tools = body.tools?.map((tool) => {
    if (!tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters))
      invalid('A tool schema must be a JSON object.');
    return {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as import('typebox').TSchema,
    };
  });
  return {
    ...(system.length ? { systemPrompt: system.join('\n\n') } : {}),
    messages,
    ...(tools ? { tools } : {}),
  };
}
export function canonicalUsage(usage: Usage): CanonicalUsageWire {
  return {
    inputTokens: usage.input + usage.cacheRead,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    ...(usage.reasoning !== undefined ? { reasoningTokens: usage.reasoning } : {}),
  };
}
export function canonicalCompletion(message: AssistantMessage): CanonicalModelCompletion {
  const stop =
    message.stopReason === 'toolUse'
      ? 'tool-calls'
      : message.stopReason === 'error'
        ? message.rawStopReason === 'content_filter'
          ? 'content-filter'
          : 'error'
        : message.stopReason === 'aborted'
          ? 'aborted'
          : message.stopReason === 'length'
            ? 'length'
            : 'stop';
  const calls = message.content.filter((part): part is ToolCall => part.type === 'toolCall');
  return {
    schemaVersion: 1,
    text: message.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join(''),
    reasoning: message.content
      .filter((part) => part.type === 'thinking')
      .map((part) => part.thinking)
      .join(''),
    toolCalls: calls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })),
    stopReason: stop,
    usage: canonicalUsage(message.usage),
    ...(message.responseId ? { providerRequestId: message.responseId } : {}),
    ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
  };
}
export function assertNativeRoute(
  model: Model,
  route: { providerId: string; modelId: string; protocol: ModelProtocol },
): void {
  if (
    model.id !== route.modelId ||
    model.provider !== route.providerId ||
    model.api !== route.protocol
  )
    throw new ModelCallError(
      'MODEL_NOT_CONFIGURED',
      'The native model does not match the selected route.',
    );
}
