import type {
  Api,
  Context,
  Model,
  SimpleStreamOptions,
  ProviderStreams,
  TextContent,
} from '../types';
import {
  CompletionBuilder,
  errorText,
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
} from './common';

const REASONING_SIGNATURE = 'miao.responses/1:';
const TOOL_SIGNATURE = 'miao.responses-tool/1:';
function parsedSignature(signature: string | undefined, prefix: string): JsonObject | undefined {
  if (!signature) return;
  try {
    const value = object(
      JSON.parse(signature.startsWith(prefix) ? signature.slice(prefix.length) : signature),
    );
    const expected = prefix === REASONING_SIGNATURE ? 'reasoning' : 'function_call';
    return value.type === expected ? value : undefined;
  } catch {
    return;
  }
}
function callId(id: string): string {
  return id.split('|')[0]!;
}
/** OpenGateway's DeepSeek Responses adapter rejects otherwise paired parallel calls. */
function openGatewayToolPairs(items: JsonObject[], model: Model<Api>): JsonObject[] {
  let affected = false;
  try {
    const base = new URL(model.baseUrl);
    affected =
      base.origin === 'https://apis.opengateway.ai' &&
      !base.username &&
      !base.password &&
      model.id === 'deepseek/deepseek-v4.1-flash-ultrafast';
  } catch {
    return items;
  }
  if (!affected) return items;
  const result: JsonObject[] = [];
  for (let index = 0; index < items.length;) {
    if (items[index]!.type !== 'function_call') {
      result.push(items[index++]!);
      continue;
    }
    let callsEnd = index;
    while (items[callsEnd]?.type === 'function_call') callsEnd++;
    let resultsEnd = callsEnd;
    while (items[resultsEnd]?.type === 'function_call_output') resultsEnd++;
    const calls = items.slice(index, callsEnd);
    const outputs = items.slice(callsEnd, resultsEnd);
    const byId = new Map(outputs.map((output) => [output.call_id, output]));
    if (
      calls.length > 1 &&
      outputs.length === calls.length &&
      byId.size === calls.length &&
      new Set(calls.map((call) => call.call_id)).size === calls.length &&
      calls.every((call) => typeof call.call_id === 'string' && byId.has(call.call_id))
    ) {
      for (const call of calls) result.push(call, byId.get(call.call_id)!);
    } else result.push(...calls, ...outputs);
    index = resultsEnd;
  }
  return result;
}

function input(context: Context, model: Model<Api>): JsonObject[] {
  const result: JsonObject[] = [];
  for (const message of context.messages) {
    if (message.role === 'user')
      result.push({
        // EasyInputMessage types `type` as optional, but a gateway that keys off it drops the item;
        // state it explicitly while keeping the content array and image blocks untouched.
        type: 'message',
        role: 'user',
        content:
          typeof message.content === 'string'
            ? [{ type: 'input_text', text: message.content }]
            : visibleContent(message.content, model, 'user').map((block) =>
                block.type === 'text'
                  ? { type: 'input_text', text: block.text }
                  : { type: 'input_image', image_url: imageUrl(block), detail: 'auto' },
              ),
      });
    else if (message.role === 'toolResult') {
      const visible = visibleContent(message.content, model, 'tool');
      const images = visible.filter((block) => block.type === 'image');
      const text = textOf(visible);
      const output = images.length
        ? [
            ...(text ? [{ type: 'input_text', text }] : []),
            ...images.map((block) => ({
              type: 'input_image',
              image_url: imageUrl(block),
              detail: 'auto',
            })),
          ]
        : text || '(no tool output)';
      result.push({ type: 'function_call_output', call_id: callId(message.toolCallId), output });
    } else {
      const reasoningIds = new Set<string>();
      for (const block of message.content) {
        if (block.type === 'thinking') {
          const item = sameRoute(message, model)
            ? parsedSignature(block.thinkingSignature, REASONING_SIGNATURE)
            : undefined;
          if (item && !reasoningIds.has(String(item.id))) {
            result.push(item);
            reasoningIds.add(String(item.id));
          }
        } else if (block.type === 'toolCall') {
          const original = sameRoute(message, model)
            ? parsedSignature(block.thoughtSignature, TOOL_SIGNATURE)
            : undefined;
          result.push({
            type: 'function_call',
            ...(original?.id || block.id.includes('|')
              ? { id: original?.id ?? block.id.split('|')[1] }
              : {}),
            call_id: callId(block.id),
            name: block.name,
            arguments: JSON.stringify(block.arguments),
          });
        } else if (block.text) {
          let signature: JsonObject | undefined;
          if (sameRoute(message, model) && block.textSignature)
            try {
              signature = object(JSON.parse(block.textSignature));
            } catch {
              if (block.textSignature.startsWith('msg_')) signature = { id: block.textSignature };
            }
          result.push({
            type: 'message',
            role: 'assistant',
            ...(signature?.id ? { id: signature.id } : {}),
            ...(signature?.phase ? { phase: signature.phase } : {}),
            content: [{ type: 'output_text', text: block.text, annotations: [] }],
          });
        }
      }
    }
  }
  return openGatewayToolPairs(result, model);
}
function payload(model: Model<Api>, context: Context, options: SimpleStreamOptions): JsonObject {
  const level = reasoningLevel(model, options);
  let offEffort = model.thinkingLevelMap?.off;
  if (offEffort === undefined)
    try {
      if (new URL(model.baseUrl).hostname === 'api.deepseek.com') offEffort = 'none';
    } catch {
      /* The transport reports an invalid endpoint. */
    }
  return {
    model: model.id,
    input: input(context, model),
    stream: true,
    store: false,
    ...(context.systemPrompt ? { instructions: context.systemPrompt } : {}),
    max_output_tokens: outputTokenLimit(model, options),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.topP === undefined ? {} : { top_p: options.topP }),
    ...(context.tools?.length
      ? {
          tools: context.tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description ?? '',
            parameters: tool.parameters,
            strict: false,
          })),
        }
      : {}),
    ...(options.toolChoice
      ? {
          tool_choice:
            typeof options.toolChoice === 'object'
              ? { type: 'function', name: options.toolChoice.function.name }
              : options.toolChoice,
        }
      : {}),
    ...(level
      ? { reasoning: { effort: level, summary: 'auto' }, include: ['reasoning.encrypted_content'] }
      : options.reasoning === 'off' && offEffort
        ? { reasoning: { effort: offEffort } }
        : {}),
    ...(options.sessionId ? { prompt_cache_key: options.sessionId } : {}),
    ...(options.cacheRetention === 'long' ? { prompt_cache_retention: '24h' } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
    ...model.samplingParams,
    ...options.samplingParams,
  };
}
/** Uses the same native conversion and request-affecting settings as the Responses call. */
export function openAIResponsesCountPayload(
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
): JsonObject {
  const request = payload(model, context, options);
  const fields = [
    'model',
    'input',
    'instructions',
    'tools',
    'tool_choice',
    'reasoning',
    'text',
    'parallel_tool_calls',
    'truncation',
    'personality',
  ];
  return Object.fromEntries(
    fields.filter((key) => request[key] !== undefined).map((key) => [key, request[key]]),
  );
}
function usage(value: JsonObject, builder: CompletionBuilder): void {
  const input = finite(value.input_tokens),
    cached = finite(object(value.input_tokens_details).cached_tokens),
    output = finite(value.output_tokens);
  const reasoning = object(value.output_tokens_details).reasoning_tokens;
  builder.message.usage = pricedUsage(builder.model, {
    input: Math.max(0, input - cached),
    output,
    cacheRead: cached,
    cacheWrite: 0,
    totalTokens: finite(value.total_tokens) || input + output,
    ...(reasoning !== undefined ? { reasoning: finite(reasoning) } : {}),
  });
}
function reconcileText(
  builder: CompletionBuilder,
  key: string,
  text: string,
  signature?: string,
): void {
  const index = builder.index(key),
    existing = index === undefined ? undefined : builder.message.content[index];
  if (existing?.type === 'text' && text.startsWith(existing.text))
    builder.text(key, text.slice(existing.text.length), signature);
  else if (existing?.type === 'text') {
    existing.text = text;
    if (signature !== undefined) existing.textSignature = signature;
  } else builder.text(key, text, signature);
}
function item(item: JsonObject, index: number, builder: CompletionBuilder, final: boolean): void {
  const key = `output:${index}`;
  if (item.type === 'function_call') {
    const blockIndex = builder.tool(
      key,
      item.call_id ?? item.id,
      item.name,
      '',
      final ? item.arguments : undefined,
    );
    const block = builder.message.content[blockIndex];
    if (block?.type === 'toolCall') block.thoughtSignature = TOOL_SIGNATURE + JSON.stringify(item);
    if (final) builder.end(key);
  } else if (item.type === 'message') {
    const signature = JSON.stringify({
      v: 1,
      id: item.id,
      ...(item.phase ? { phase: item.phase } : {}),
    });
    const content = Array.isArray(item.content) ? item.content : [];
    content.forEach((raw: unknown, contentIndex: number) => {
      const part = object(raw);
      const text = part.type === 'refusal' ? part.refusal : part.text;
      if (typeof text === 'string') {
        const textKey = `${key}:text:${contentIndex}`;
        reconcileText(builder, textKey, text, signature);
        if (final) builder.end(textKey);
      }
    });
    if (final && content.length === 0) {
      for (let part = 0; part < builder.message.content.length; part++) {
        const block = builder.message.content[part];
        if (block?.type === 'text' && builder.index(`${key}:text:0`) === part)
          (block as TextContent).textSignature = signature;
      }
    }
  } else if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary) ? item.summary : [];
    if (summary.length === 0)
      builder.thinking(
        `${key}:reasoning:0`,
        '',
        final ? REASONING_SIGNATURE + JSON.stringify(item) : undefined,
      );
    summary.forEach((raw: unknown, summaryIndex: number) => {
      const part = object(raw),
        reasoningKey = `${key}:reasoning:${summaryIndex}`,
        existingIndex = builder.index(reasoningKey);
      const existing =
        existingIndex === undefined ? undefined : builder.message.content[existingIndex];
      const text = typeof part.text === 'string' ? part.text : '';
      const delta =
        existing?.type === 'thinking' && text.startsWith(existing.thinking)
          ? text.slice(existing.thinking.length)
          : existing
            ? ''
            : text;
      builder.thinking(
        reasoningKey,
        delta,
        final ? REASONING_SIGNATURE + JSON.stringify(item) : undefined,
      );
      if (final) builder.end(reasoningKey);
    });
  }
}
function response(body: JsonObject, builder: CompletionBuilder): void {
  if (typeof body.id === 'string') builder.message.responseId = body.id;
  if (typeof body.model === 'string') builder.message.responseModel = body.model;
  if (body.usage) usage(object(body.usage), builder);
  if (Array.isArray(body.output))
    body.output.forEach((raw: unknown, index: number) => item(object(raw), index, builder, true));
  const status = body.status;
  if (status === 'failed' || body.error) {
    builder.message.stopReason = 'error';
    builder.message.errorMessage = body.error ? errorText(body.error) : 'Responses request failed.';
  } else if (status === 'incomplete') {
    const reason = object(body.incomplete_details).reason;
    builder.message.rawStopReason = reason;
    builder.message.stopReason = reason === 'max_output_tokens' ? 'length' : 'error';
    if (reason !== 'max_output_tokens')
      builder.message.errorMessage = `Responses request is incomplete: ${reason ?? 'unknown reason'}`;
  } else
    builder.message.stopReason = builder.message.content.some((block) => block.type === 'toolCall')
      ? 'toolUse'
      : 'stop';
  builder.completed = true;
}
export function openAIResponsesApi(): ProviderStreams {
  const stream = (model: Model<Api>, context: Context, options: SimpleStreamOptions = {}) =>
    nativeStream(
      {
        suffix: 'responses',
        protocol: 'openai-responses',
        outputTokenField: 'max_output_tokens',
        headers: (_model, input) => ({
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
        }),
        payload,
        event: (event, builder) => {
          const index = finite(event.output_index),
            key = `output:${index}`;
          if (event.type === 'response.created' || event.type === 'response.in_progress') {
            const data = object(event.response);
            builder.message.responseId = data.id;
            builder.message.responseModel = data.model;
          } else if (event.type === 'response.output_item.added')
            item(object(event.item), index, builder, false);
          else if (event.type === 'response.output_item.done')
            item(object(event.item), index, builder, true);
          else if (
            event.type === 'response.output_text.delta' ||
            event.type === 'response.refusal.delta'
          )
            builder.text(`${key}:text:${event.content_index ?? 0}`, event.delta ?? '');
          else if (
            event.type === 'response.output_text.done' ||
            event.type === 'response.refusal.done'
          ) {
            const textKey = `${key}:text:${event.content_index ?? 0}`;
            reconcileText(builder, textKey, event.text ?? event.refusal ?? '');
            builder.end(textKey);
          } else if (
            event.type === 'response.reasoning_summary_text.delta' ||
            event.type === 'response.reasoning_text.delta'
          )
            builder.thinking(
              `${key}:reasoning:${event.summary_index ?? event.content_index ?? 0}`,
              event.delta ?? '',
            );
          else if (event.type === 'response.function_call_arguments.delta')
            builder.tool(key, undefined, undefined, event.delta ?? '');
          else if (event.type === 'response.function_call_arguments.done')
            builder.tool(key, undefined, undefined, '', event.arguments ?? '{}');
          else if (
            event.type === 'response.completed' ||
            event.type === 'response.incomplete' ||
            event.type === 'response.failed'
          )
            response(object(event.response), builder);
        },
        json: response,
      },
      model,
      context,
      options,
    );
  return { stream, streamSimple: stream };
}
