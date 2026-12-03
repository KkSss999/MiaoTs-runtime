import type { Api, Context, Model, SimpleStreamOptions, ProviderStreams } from '../types';
import {
  CompletionBuilder,
  finite,
  nativeStream,
  object,
  outputTokenLimit,
  pricedUsage,
  reasoningLevel,
  sameRoute,
  visibleContent,
  type JsonObject,
} from './common';

function contentOf(context: Context, model: Model<Api>): JsonObject[] {
  const messages: JsonObject[] = [];
  const append = (role: 'user' | 'assistant', content: JsonObject[]) => {
    if (!content.length) return;
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content });
  };
  let errorImages: JsonObject[] = [];
  const flushImages = () => {
    append('user', errorImages);
    errorImages = [];
  };
  for (const message of context.messages) {
    if (message.role !== 'toolResult') flushImages();
    if (message.role === 'user')
      append(
        'user',
        typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : visibleContent(message.content, model, 'user').map((block) =>
              block.type === 'text'
                ? { type: 'text', text: block.text }
                : {
                    type: 'image',
                    source: { type: 'base64', media_type: block.mimeType, data: block.data },
                  },
            ),
      );
    else if (message.role === 'toolResult') {
      const visible = visibleContent(message.content, model, 'tool');
      const images = visible.filter((block) => block.type === 'image');
      const content = visible.map((block) =>
        block.type === 'text'
          ? { type: 'text', text: block.text }
          : message.isError
            ? { type: 'text', text: '(image attached after the tool results)' }
            : {
                type: 'image',
                source: { type: 'base64', media_type: block.mimeType, data: block.data },
              },
      );
      append('user', [
        {
          type: 'tool_result',
          tool_use_id: message.toolCallId,
          is_error: message.isError,
          content: content.length ? content : [{ type: 'text', text: '(no tool output)' }],
        },
      ]);
      if (message.isError && images.length)
        errorImages.push(
          {
            type: 'text',
            text: `Images from the error result of tool call ${message.toolCallId} (${message.toolName}):`,
          },
          ...images.map((block) => ({
            type: 'image',
            source: { type: 'base64', media_type: block.mimeType, data: block.data },
          })),
        );
    } else
      append(
        'assistant',
        message.content.flatMap<JsonObject>((block) => {
          if (block.type === 'text') return block.text ? [{ type: 'text', text: block.text }] : [];
          if (block.type === 'toolCall')
            return [{ type: 'tool_use', id: block.id, name: block.name, input: block.arguments }];
          if (sameRoute(message, model) && block.thinkingSignature)
            return block.redacted
              ? [{ type: 'redacted_thinking', data: block.thinkingSignature }]
              : [
                  {
                    type: 'thinking',
                    thinking: block.thinking,
                    signature: block.thinkingSignature,
                  },
                ];
          return [];
        }),
      );
  }
  flushImages();
  return messages;
}
function payload(model: Model<Api>, context: Context, options: SimpleStreamOptions): JsonObject {
  const level = reasoningLevel(model, options),
    budgetLevels: Record<string, number> = {
      minimal: 1024,
      low: 2048,
      medium: 8192,
      high: 16384,
      xhigh: 32768,
      max: 32768,
    };
  const maxTokens = outputTokenLimit(model, options);
  const request: JsonObject = {
    model: model.id,
    messages: contentOf(context, model),
    max_tokens: maxTokens,
    stream: true,
    ...(context.systemPrompt ? { system: [{ type: 'text', text: context.systemPrompt }] } : {}),
    ...(context.tools?.length
      ? {
          tools: context.tools.map((tool) => ({
            name: tool.name,
            description: tool.description ?? '',
            input_schema: anthropicInputSchema(tool.parameters),
          })),
        }
      : {}),
    ...(options.toolChoice
      ? {
          tool_choice:
            typeof options.toolChoice === 'object'
              ? { type: 'tool', name: options.toolChoice.function.name }
              : options.toolChoice === 'required'
                ? { type: 'any' }
                : { type: options.toolChoice },
        }
      : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
  if (level) {
    // Explicit configuration can select adaptive thinking; legacy models use a bounded token budget.
    const configured = object(model.samplingParams).thinking;
    if (object(configured).type === 'adaptive') {
      request.thinking = configured;
      request.output_config = { effort: level };
    } else {
      const custom = options.thinkingBudgets as Record<string, number> | undefined;
      const configuredBudget = custom && Object.hasOwn(custom, level) ? custom[level] : undefined;
      const budget =
        configuredBudget === undefined ? (budgetLevels[level] ?? 8192) : configuredBudget;
      if (!Number.isSafeInteger(budget) || budget < 1024)
        throw new Error(
          'ANTHROPIC_THINKING_BUDGET_INVALID: A manual thinking budget must be an integer of at least 1024 tokens.',
        );
      if (maxTokens <= 1024)
        throw new Error('Anthropic thinking needs an output budget above 1024 tokens.');
      request.thinking = { type: 'enabled', budget_tokens: Math.min(budget, maxTokens - 1) };
    }
  } else {
    if (model.reasoning && options.reasoning === 'off') request.thinking = { type: 'disabled' };
    if (options.temperature !== undefined) request.temperature = options.temperature;
    if (options.topP !== undefined) request.top_p = options.topP;
    if (options.topK !== undefined) request.top_k = options.topK;
  }
  if (options.cacheRetention !== 'none') {
    const cacheControl = {
      type: 'ephemeral',
      ...(options.cacheRetention === 'long' ? { ttl: '1h' } : {}),
    };
    const system = request.system as JsonObject[] | undefined;
    if (system?.length) system[system.length - 1]!.cache_control = cacheControl;
    const tools = request.tools as JsonObject[] | undefined;
    if (tools?.length) tools[tools.length - 1]!.cache_control = cacheControl;
    const last = object(request.messages.at(-1));
    const content = last.content as JsonObject[] | undefined;
    if (content?.length) content[content.length - 1]!.cache_control = cacheControl;
  }
  return request;
}
function validateThinking(payload: JsonObject): void {
  const thinking = object(payload.thinking);
  if (thinking.type !== 'enabled') return;
  if (
    !Number.isSafeInteger(thinking.budget_tokens) ||
    thinking.budget_tokens < 1024 ||
    thinking.budget_tokens >= payload.max_tokens
  )
    throw new Error(
      'ANTHROPIC_THINKING_BUDGET_INVALID: Manual thinking must fit inside the final output allowance.',
    );
}
function usage(value: JsonObject, builder: CompletionBuilder): void {
  const old = builder.message.usage;
  const input = value.input_tokens === undefined ? old.input : finite(value.input_tokens);
  const output = value.output_tokens === undefined ? old.output : finite(value.output_tokens);
  const cacheRead =
    value.cache_read_input_tokens === undefined
      ? old.cacheRead
      : finite(value.cache_read_input_tokens);
  const cacheWrite =
    value.cache_creation_input_tokens === undefined
      ? old.cacheWrite
      : finite(value.cache_creation_input_tokens);
  builder.message.usage = pricedUsage(builder.model, {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    ...(object(value.cache_creation).ephemeral_1h_input_tokens !== undefined
      ? { cacheWrite1h: finite(object(value.cache_creation).ephemeral_1h_input_tokens) }
      : old.cacheWrite1h !== undefined
        ? { cacheWrite1h: old.cacheWrite1h }
        : {}),
  });
}
function stop(reason: unknown, builder: CompletionBuilder): void {
  if (reason === undefined || reason === null) return;
  builder.message.rawStopReason = String(reason);
  builder.message.stopReason =
    reason === 'tool_use'
      ? 'toolUse'
      : reason === 'max_tokens'
        ? 'length'
        : reason === 'refusal'
          ? 'error'
          : 'stop';
  if (reason === 'refusal') builder.message.errorMessage = 'Anthropic refused the completion.';
}
function start(block: JsonObject, key: string, builder: CompletionBuilder): void {
  if (block.type === 'text') builder.text(key, block.text ?? '');
  else if (block.type === 'thinking') builder.thinking(key, block.thinking ?? '', block.signature);
  else if (block.type === 'redacted_thinking') builder.thinking(key, '', block.data, true);
  else if (block.type === 'tool_use')
    builder.tool(
      key,
      block.id,
      block.name,
      '',
      Object.keys(object(block.input)).length ? block.input : undefined,
    );
}
/**
 * Anthropic rejects `oneOf`, `anyOf` and `allOf` at the top level of a tool `input_schema`, but a
 * tool may legitimately accept more than one argument shape (for example `file_read`, which also
 * reads `skill://` and `result://` resources, or a host tool with a union of operations).
 *
 * The wire schema is the loose union of those branches: their properties merged (a field defined
 * differently by two branches keeps both definitions as a nested `anyOf`), and only the fields
 * every branch requires kept required. Every argument set some branch accepts stays describable,
 * nothing is narrowed to one branch, and the executing side keeps validating against the untouched
 * original schema.
 */
export function anthropicInputSchema(schema: unknown): unknown {
  const input = object(schema);
  if (!hasComposition(input)) return schema;
  const { properties, required } = flatten(input);
  const projected: JsonObject = { ...input, type: 'object', properties };
  for (const key of ['anyOf', 'oneOf', 'allOf']) delete projected[key];
  if (required.size) projected.required = [...required];
  else delete projected.required;
  return projected;
}

function hasComposition(schema: JsonObject): boolean {
  return ['anyOf', 'oneOf', 'allOf'].some((key) => Array.isArray(schema[key]) && schema[key]);
}

function branchesOf(schema: JsonObject, key: 'anyOf' | 'oneOf' | 'allOf'): JsonObject[] {
  return Array.isArray(schema[key]) ? schema[key].map(object) : [];
}

function requiredOf(schema: JsonObject): string[] {
  return Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
}

/** A field two branches describe differently keeps both descriptions. */
function mergeProperty(properties: JsonObject, key: string, value: unknown): void {
  const existing = properties[key];
  if (existing === undefined) {
    properties[key] = value;
    return;
  }
  if (JSON.stringify(existing) === JSON.stringify(value)) return;
  const alternatives =
    object(existing).anyOf && Object.keys(object(existing)).length === 1
      ? (object(existing).anyOf as unknown[])
      : [existing];
  properties[key] = { anyOf: [...alternatives, value] };
}

function flatten(schema: JsonObject): { properties: JsonObject; required: Set<string> } {
  const properties: JsonObject = {};
  for (const [key, value] of Object.entries(object(schema.properties)))
    mergeProperty(properties, key, value);
  const required = new Set(requiredOf(schema));
  // An intersection requires everything any branch requires.
  for (const branch of branchesOf(schema, 'allOf')) {
    const nested = flatten(branch);
    mergeProperties(properties, nested.properties);
    for (const key of nested.required) required.add(key);
  }
  // A union requires only what every branch requires, and offers every branch's properties.
  const alternatives = [...branchesOf(schema, 'anyOf'), ...branchesOf(schema, 'oneOf')];
  if (alternatives.length) {
    const nested = alternatives.map(flatten);
    for (const branch of nested) mergeProperties(properties, branch.properties);
    for (const key of nested[0]!.required)
      if (nested.every((branch) => branch.required.has(key))) required.add(key);
  }
  return { properties, required };
}

function mergeProperties(target: JsonObject, source: JsonObject): void {
  for (const [key, value] of Object.entries(source)) mergeProperty(target, key, value);
}

export function anthropicMessagesApi(): ProviderStreams {
  const stream = (model: Model<Api>, context: Context, options: SimpleStreamOptions = {}) =>
    nativeStream(
      {
        suffix: 'messages',
        protocol: 'anthropic-messages',
        outputTokenField: 'max_tokens',
        validatePayload: validateThinking,
        headers: (_model, input) => ({
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'anthropic-version': '2023-06-01',
          ...(input.apiKey ? { 'x-api-key': input.apiKey } : {}),
        }),
        payload,
        event: (event, builder) => {
          const key = `block:${event.index ?? 0}`;
          if (event.type === 'message_start') {
            const message = object(event.message);
            builder.message.responseId = message.id;
            builder.message.responseModel = message.model;
            if (message.usage) usage(object(message.usage), builder);
          } else if (event.type === 'content_block_start')
            start(object(event.content_block), key, builder);
          else if (event.type === 'content_block_delta') {
            const delta = object(event.delta);
            if (delta.type === 'text_delta') builder.text(key, delta.text ?? '');
            else if (delta.type === 'thinking_delta') builder.thinking(key, delta.thinking ?? '');
            else if (delta.type === 'signature_delta') {
              const index = builder.index(key),
                block = index === undefined ? undefined : builder.message.content[index];
              builder.thinking(
                key,
                '',
                (block?.type === 'thinking' ? (block.thinkingSignature ?? '') : '') +
                  (delta.signature ?? ''),
              );
            } else if (delta.type === 'input_json_delta')
              builder.tool(key, undefined, undefined, delta.partial_json ?? '');
          } else if (event.type === 'content_block_stop') builder.end(key);
          else if (event.type === 'message_delta') {
            stop(object(event.delta).stop_reason, builder);
            if (event.usage) usage(object(event.usage), builder);
          } else if (event.type === 'message_stop') builder.completed = true;
        },
        json: (body, builder) => {
          builder.message.responseId = body.id;
          builder.message.responseModel = body.model;
          (Array.isArray(body.content) ? body.content : []).forEach(
            (block: unknown, index: number) => {
              const value = object(block);
              const key = `block:${index}`;
              start(value, key, builder);
              if (value.type === 'tool_use')
                builder.tool(key, value.id, value.name, '', value.input ?? {});
            },
          );
          if (body.usage) usage(object(body.usage), builder);
          stop(body.stop_reason, builder);
          builder.completed = true;
        },
      },
      model,
      context,
      options,
    );
  return { stream, streamSimple: stream };
}
