import type {
  Api,
  Context,
  Model,
  SimpleStreamOptions,
  ProviderStreams,
  AssistantMessage,
} from '../types';
import {
  CompletionBuilder,
  finite,
  imageUrl,
  nativeStream,
  object,
  outputTokenLimit,
  pricedUsage,
  reasoningLevel,
  sameRoute,
  textOf,
  visibleContent,
  type JsonObject,
  type OutputTokenField,
} from './common';

const REASONING_SIGNATURE = 'miao.openrouter/1:';
function detailsOf(message: AssistantMessage): unknown[] {
  const details: unknown[] = [];
  for (const block of message.content) {
    if (block.type !== 'thinking' || !block.thinkingSignature) continue;
    const signature = block.thinkingSignature;
    try {
      const value: unknown = JSON.parse(
        signature.startsWith(REASONING_SIGNATURE)
          ? signature.slice(REASONING_SIGNATURE.length)
          : signature,
      );
      // Older transcripts already carry provider-native JSON without a Miao envelope.
      if (Array.isArray(value)) details.push(...value);
      else if (Array.isArray(object(value).reasoning_details))
        details.push(...object(value).reasoning_details);
      else if (
        typeof object(value).type === 'string' &&
        object(value).type.startsWith('reasoning.')
      )
        details.push(value);
    } catch {
      /* An opaque signature for another protocol is not an OpenRouter detail. */
    }
  }
  return details;
}
function messages(context: Context, model: Model<Api>): JsonObject[] {
  const result: JsonObject[] = [];
  let pendingImages: JsonObject[] = [];
  const flushImages = () => {
    if (pendingImages.length) {
      result.push({ role: 'user', content: pendingImages });
      pendingImages = [];
    }
  };
  if (context.systemPrompt) result.push({ role: 'system', content: context.systemPrompt });
  for (const message of context.messages) {
    if (message.role !== 'toolResult') flushImages();
    if (message.role === 'user')
      result.push({
        role: 'user',
        content:
          typeof message.content === 'string'
            ? message.content
            : visibleContent(message.content, model, 'user').map((block) =>
                block.type === 'text'
                  ? { type: 'text', text: block.text }
                  : { type: 'image_url', image_url: { url: imageUrl(block) } },
              ),
      });
    else if (message.role === 'toolResult') {
      const visible = visibleContent(message.content, model, 'tool');
      const images = visible.filter((block) => block.type === 'image');
      result.push({
        role: 'tool',
        tool_call_id: message.toolCallId,
        content: textOf(visible) || (images.length ? '(see attached image)' : '(no tool output)'),
        ...((model.compat as JsonObject | undefined)?.requiresToolResultName
          ? { name: message.toolName }
          : {}),
      });
      if (images.length)
        pendingImages.push(
          {
            type: 'text',
            text: `Tool ${message.toolName} (${message.toolCallId}) returned these images.`,
          },
          ...images.map((block) => ({ type: 'image_url', image_url: { url: imageUrl(block) } })),
        );
    } else {
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
      const calls = message.content
        .filter((block) => block.type === 'toolCall')
        .map((block) => ({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.arguments) },
        }));
      const thinking = message.content
        .flatMap((block) => (block.type === 'thinking' && !block.redacted ? [block.thinking] : []))
        .join('');
      const details = sameRoute(message, model) ? detailsOf(message) : [];
      result.push({
        role: 'assistant',
        content: text || null,
        ...(calls.length ? { tool_calls: calls } : {}),
        ...(sameRoute(message, model) && thinking ? { reasoning_content: thinking } : {}),
        ...(details.length ? { reasoning_details: details } : {}),
      });
    }
  }
  flushImages();
  return result;
}
function family(model: Model<Api>): 'openrouter' | 'moonshotai' | 'openai' | 'deepseek' | 'other' {
  if (
    model.provider === 'openrouter' ||
    model.provider === 'moonshotai' ||
    model.provider === 'openai' ||
    model.provider === 'deepseek'
  )
    return model.provider;
  try {
    const hostname = new URL(model.baseUrl).hostname;
    if (hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai')) return 'openrouter';
    if (
      hostname === 'moonshot.ai' ||
      hostname.endsWith('.moonshot.ai') ||
      hostname === 'moonshot.cn' ||
      hostname.endsWith('.moonshot.cn')
    )
      return 'moonshotai';
    if (hostname === 'api.openai.com') return 'openai';
    if (hostname === 'api.deepseek.com') return 'deepseek';
  } catch {
    /* The fetch boundary reports malformed endpoints. */
  }
  return 'other';
}
function outputTokenField(model: Model<Api>): OutputTokenField {
  return (
    object(model.compat).maxTokensField ??
    (family(model) === 'openai' && /^(?:o\d|gpt-5)/.test(model.id)
      ? 'max_completion_tokens'
      : 'max_tokens')
  );
}
function payload(model: Model<Api>, context: Context, options: SimpleStreamOptions): JsonObject {
  const compat = object(model.compat),
    level = reasoningLevel(model, options),
    vendor = family(model);
  const maxField = outputTokenField(model);
  const request: JsonObject = {
    model: model.id,
    messages: messages(context, model),
    stream: true,
    ...(compat.supportsUsageInStreaming === false
      ? {}
      : { stream_options: { include_usage: true } }),
    [maxField]: outputTokenLimit(model, options),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.topP === undefined ? {} : { top_p: options.topP }),
    ...(context.tools?.length
      ? {
          tools: context.tools.map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description ?? '',
              parameters: tool.parameters,
            },
          })),
        }
      : {}),
    ...(options.toolChoice ? { tool_choice: options.toolChoice } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
  if (vendor === 'openrouter') {
    if (level) request.reasoning = { effort: level };
    else if (model.reasoning && options.reasoning === 'off') request.reasoning = { enabled: false };
  } else if (vendor === 'moonshotai') {
    if (model.reasoning && (level || options.reasoning === 'off'))
      request.thinking = { type: level ? 'enabled' : 'disabled' };
    if (level && compat.supportsReasoningEffort !== false) request.reasoning_effort = level;
  } else if (vendor === 'deepseek') {
    if (model.reasoning && (level || options.reasoning === 'off'))
      request.thinking = { type: level ? 'enabled' : 'disabled' };
    if (level && compat.supportsReasoningEffort !== false) request.reasoning_effort = level;
  } else if (level && compat.supportsReasoningEffort !== false) request.reasoning_effort = level;
  else if (options.reasoning === 'off' && model.thinkingLevelMap?.off)
    request.reasoning_effort = model.thinkingLevelMap.off;
  return { ...request, ...model.samplingParams, ...options.samplingParams };
}
function usage(value: JsonObject, builder: CompletionBuilder): void {
  const details = object(value.prompt_tokens_details),
    completion = object(value.completion_tokens_details);
  const cacheRead = finite(details.cached_tokens ?? value.prompt_cache_hit_tokens),
    cacheWrite = finite(details.cache_write_tokens ?? value.cache_creation_input_tokens);
  const prompt = finite(value.prompt_tokens ?? value.input_tokens);
  builder.message.usage = pricedUsage(builder.model, {
    input: Math.max(0, prompt - cacheRead - cacheWrite),
    output: finite(value.completion_tokens ?? value.output_tokens),
    cacheRead,
    cacheWrite,
    ...(completion.reasoning_tokens !== undefined
      ? { reasoning: finite(completion.reasoning_tokens) }
      : {}),
    totalTokens:
      finite(value.total_tokens) || prompt + finite(value.completion_tokens ?? value.output_tokens),
  });
}
function mergeReasoningDetails(value: unknown[], builder: CompletionBuilder): void {
  const current = detailsOf(builder.message).map(object);
  for (const raw of value) {
    const next = object(raw),
      key = next.index ?? next.id ?? current.length;
    let existing = current.find((detail) => (detail.index ?? detail.id) === key);
    if (!existing) {
      existing = { ...next };
      current.push(existing);
    } else
      for (const [name, part] of Object.entries(next))
        existing[name] =
          ['text', 'summary', 'data', 'signature'].includes(name) && typeof part === 'string'
            ? String(existing[name] ?? '') + part
            : part;
  }
  builder.thinking('reasoning', '', REASONING_SIGNATURE + JSON.stringify(current));
}
function event(chunk: JsonObject, builder: CompletionBuilder): void {
  if (typeof chunk.id === 'string') builder.message.responseId = chunk.id;
  if (typeof chunk.model === 'string') builder.message.responseModel = chunk.model;
  if (chunk.usage) usage(object(chunk.usage), builder);
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  const choice = object(choices.find((raw) => object(raw).index === 0) ?? choices[0]);
  const delta = object(choice.delta ?? choice.message);
  if (typeof delta.content === 'string') builder.text('text', delta.content);
  if (typeof delta.refusal === 'string') builder.text('text', delta.refusal);
  const thought = delta.reasoning_content ?? delta.reasoning;
  if (typeof thought === 'string') builder.thinking('reasoning', thought);
  if (Array.isArray(delta.reasoning_details)) {
    if (typeof thought !== 'string')
      for (const raw of delta.reasoning_details) {
        const detail = object(raw);
        if (typeof detail.text === 'string') builder.thinking('reasoning', detail.text);
        else if (typeof detail.summary === 'string') builder.thinking('reasoning', detail.summary);
      }
    mergeReasoningDetails(delta.reasoning_details, builder);
  }
  (Array.isArray(delta.tool_calls) ? delta.tool_calls : []).forEach(
    (raw: unknown, index: number) => {
      const call = object(raw),
        fn = object(call.function);
      builder.tool(
        `tool:${call.index ?? index}`,
        call.id,
        fn.name,
        typeof fn.arguments === 'string' ? fn.arguments : '',
      );
    },
  );
  if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
    builder.message.rawStopReason = String(choice.finish_reason);
    builder.message.stopReason =
      choice.finish_reason === 'length'
        ? 'length'
        : choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call'
          ? 'toolUse'
          : choice.finish_reason === 'content_filter'
            ? 'error'
            : 'stop';
    if (choice.finish_reason === 'content_filter')
      builder.message.errorMessage = 'Provider rejected the completion through its content filter.';
    builder.completed = true;
  }
}
export function openAICompletionsApi(): ProviderStreams {
  const stream = (model: Model<Api>, context: Context, options: SimpleStreamOptions = {}) =>
    nativeStream(
      {
        suffix: 'chat/completions',
        protocol: 'openai-completions',
        outputTokenField,
        headers: (_model, input) => ({
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
        }),
        payload,
        event: (chunk, builder) => event(chunk, builder),
        json: (body, builder) => {
          event(body, builder);
          builder.completed = true;
        },
      },
      model,
      context,
      options,
    );
  return { stream, streamSimple: stream };
}
