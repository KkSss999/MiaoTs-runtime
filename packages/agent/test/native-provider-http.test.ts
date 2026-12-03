import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from './vitest-compat';
import { Agent } from '../src/core';
import {
  anthropicMessagesApi,
  openAICompletionsApi,
  openAIResponsesApi,
  anthropicProvider,
  openaiProvider,
  openrouterProvider,
  moonshotaiProvider,
} from '../src/model/native/providers';
import { createModels } from '../src/model/native/models';
import { fauxAssistantMessage, fauxToolCall } from '../src/model/native/faux';
import { Type } from '../src/model/native/schema';
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  ProviderStreams,
} from '../src/model/native/types';
import { ProviderRegistry } from '../src/model/provider-registry';
import { openAIResponsesCountPayload } from '../src/model/native/providers/responses';
import { createMiaoUserProvider } from '../src/model/user-provider';
import { classifyAgentError, type EffectiveModelConfig } from '../src/foundation/contracts';

type Body = Record<string, any>;
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});
async function server(
  handler: (
    body: Body,
    request: IncomingMessage,
    response: ServerResponse,
    index: number,
  ) => void | Promise<void>,
) {
  const requests: Array<{ body: Body; request: IncomingMessage }> = [];
  const instance = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (chunk) => parts.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(parts).toString());
      requests.push({ body, request });
      void Promise.resolve(handler(body, request, response, requests.length)).catch((error) => {
        if (!response.headersSent) response.writeHead(500);
        response.end(String(error));
      });
    });
  });
  servers.push(instance);
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind.');
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}
function sseEvent(value: unknown) {
  return typeof value === 'string'
    ? `data: ${value}\r\n\r\n`
    : `event: ${(value as Body).type ?? 'message'}\r\ndata: ${JSON.stringify(value)}\r\n\r\n`;
}
async function send(response: ServerResponse, events: unknown[], split = false) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const bytes = Buffer.from(': keepalive\r\n\r\n' + events.map(sseEvent).join(''));
  if (split) {
    for (let offset = 0; offset < bytes.length; offset += 17) {
      if (response.destroyed) return;
      response.write(bytes.subarray(offset, offset + 17));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } else response.write(bytes);
  response.end();
}
function model(api: Api, baseUrl: string, provider = 'local'): Model {
  return {
    id: 'host-model',
    name: 'Host model',
    api,
    provider,
    baseUrl,
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 100000,
    maxTokens: 64000,
    cost: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 1.25 },
  };
}
const tools = [
  {
    name: 'weather',
    description: 'Read weather.',
    parameters: Type.Object({ city: Type.String() }),
  },
];
function context(): Context {
  return {
    systemPrompt: 'Use the supplied tools.',
    tools,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Weather in 上海?' },
          { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
        ],
        timestamp: 1,
      },
    ],
  };
}
async function collect(stream: ReturnType<ProviderStreams['streamSimple']>) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { message: await stream.result(), events };
}

it('does not abort an active response stream when the connection timeout expires', async () => {
  const fixture = await server(async (_body, _request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(
      sseEvent({ choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }] }),
    );
    await new Promise((resolve) => setTimeout(resolve, 180));
    response.write(sseEvent({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
    response.end(sseEvent('[DONE]'));
  });
  const { message } = await collect(
    openAICompletionsApi().streamSimple(model('openai-completions', fixture.baseUrl), context(), {
      timeoutMs: 100,
    }),
  );
  expect(message.stopReason).toBe('stop');
  expect(message.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'hello' }));
});
function toolResult(message: AssistantMessage): Context['messages'][number] {
  const tool = message.content.find((part) => part.type === 'toolCall');
  if (!tool || tool.type !== 'toolCall') throw new Error('No tool call.');
  return {
    role: 'toolResult',
    toolCallId: tool.id,
    toolName: tool.name,
    isError: false,
    content: [
      { type: 'text', text: 'Sunny' },
      { type: 'image', mimeType: 'image/png', data: 'c3Vubnk=' },
    ],
    timestamp: 2,
  };
}
function completedChat(text = 'OK') {
  return [
    {
      id: 'chat_1',
      model: 'actual-model',
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    '[DONE]',
  ];
}

it('streams Chat Completions over HTTP with UTF-8 fragments, tools, reasoning continuity and cached usage', async () => {
  const fixture = await server((_body, _request, response) =>
    send(
      response,
      [
        {
          id: 'chat_tool',
          model: 'serving-model',
          choices: [
            {
              index: 0,
              delta: {
                content: '你好 ',
                reasoning: 'Inspect ',
                reasoning_details: [{ index: 0, type: 'reasoning.encrypted', data: 'opaque-' }],
              },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                reasoning: 'weather',
                reasoning_details: [{ index: 0, type: 'reasoning.encrypted', data: 'signature' }],
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_weather',
                    type: 'function',
                    function: { name: 'weather', arguments: '{"city":' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '"上海"}' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        },
        {
          choices: [],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 8,
            total_tokens: 28,
            prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 },
            completion_tokens_details: { reasoning_tokens: 3 },
          },
        },
        '[DONE]',
      ],
      true,
    ),
  );
  const selected = {
    ...model('openai-completions', fixture.baseUrl, 'openrouter'),
    headers: { 'x-remove': 'remove', 'x-model': 'kept' },
  };
  const first = await collect(
    openAICompletionsApi().streamSimple(selected, context(), {
      apiKey: 'test-secret',
      reasoning: 'low',
      headers: { 'x-remove': null, 'x-caller': 'kept' },
      maxTokens: 1000,
    }),
  );
  expect(first.message.stopReason).toBe('toolUse');
  expect(first.message.responseId).toBe('chat_tool');
  expect(first.message.responseModel).toBe('serving-model');
  expect(first.message.content).toEqual(
    expect.arrayContaining([
      { type: 'text', text: '你好 ' },
      expect.objectContaining({ type: 'thinking', thinking: 'Inspect weather' }),
      expect.objectContaining({
        type: 'toolCall',
        id: 'call_weather',
        arguments: { city: '上海' },
      }),
    ]),
  );
  expect(first.message.usage).toMatchObject({
    input: 13,
    output: 8,
    cacheRead: 5,
    cacheWrite: 2,
    reasoning: 3,
    totalTokens: 28,
  });
  expect(first.message.usage.cost.total).toBeCloseTo((13 + 16 + 1.25 + 2.5) / 1e6);
  expect(first.events.filter((event) => event.type === 'toolcall_end')).toHaveLength(1);
  const initial = fixture.requests[0]!;
  expect(initial.request.url).toBe('/v1/chat/completions');
  expect(initial.request.headers.authorization).toBe('Bearer test-secret');
  expect(initial.request.headers['x-remove']).toBeUndefined();
  expect(initial.request.headers['x-model']).toBe('kept');
  expect(initial.request.headers['x-caller']).toBe('kept');
  expect(initial.body.reasoning).toEqual({ effort: 'low' });
  expect(initial.body.stream_options).toEqual({ include_usage: true });
  expect(initial.body.messages[1].content[1].image_url.url).toContain('data:image/png;base64,');
  await collect(
    openAICompletionsApi().streamSimple(
      selected,
      { ...context(), messages: [...context().messages, first.message, toolResult(first.message)] },
      { apiKey: 'test-secret' },
    ),
  );
  const replay = fixture.requests[1]!.body.messages;
  expect(replay.find((message: Body) => message.role === 'assistant').reasoning_details).toEqual([
    { index: 0, type: 'reasoning.encrypted', data: 'opaque-signature' },
  ]);
  expect(replay.find((message: Body) => message.role === 'tool')).toMatchObject({
    tool_call_id: 'call_weather',
    content: 'Sunny',
  });
  expect(replay.at(-1).content.at(-1).image_url.url).toBe('data:image/png;base64,c3Vubnk=');
});

it('streams Anthropic thinking signatures, tool JSON, images and cumulative cache usage without losing replay identity', async () => {
  const fixture = await server((_body, _request, response) =>
    send(
      response,
      [
        {
          type: 'message_start',
          message: {
            id: 'msg_1',
            model: 'claude-serving',
            usage: {
              input_tokens: 10,
              output_tokens: 1,
              cache_read_input_tokens: 4,
              cache_creation_input_tokens: 2,
              cache_creation: { ephemeral_1h_input_tokens: 2 },
            },
          },
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Consider the weather' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'signed-' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'reasoning' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'weather', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"city":"上海"}' },
        },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ],
      true,
    ),
  );
  const selected = model('anthropic-messages', fixture.baseUrl, 'anthropic');
  const first = await collect(
    anthropicMessagesApi().streamSimple(selected, context(), {
      apiKey: 'anthropic-secret',
      reasoning: 'low',
      maxTokens: 4096,
      cacheRetention: 'long',
    }),
  );
  expect(first.message.stopReason).toBe('toolUse');
  expect(first.message.content[0]).toEqual({
    type: 'thinking',
    thinking: 'Consider the weather',
    thinkingSignature: 'signed-reasoning',
  });
  expect(first.message.usage).toMatchObject({
    input: 10,
    output: 5,
    cacheRead: 4,
    cacheWrite: 2,
    cacheWrite1h: 2,
    totalTokens: 21,
  });
  expect(first.message.usage.cost.cacheWrite).toBeCloseTo(4 / 1e6);
  const request = fixture.requests[0]!;
  expect(request.request.headers['x-api-key']).toBe('anthropic-secret');
  expect(request.request.headers['anthropic-version']).toBe('2023-06-01');
  expect(request.body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
  expect(request.body.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  expect(request.body.messages[0].content[1].source).toMatchObject({
    type: 'base64',
    media_type: 'image/png',
  });
  await collect(
    anthropicMessagesApi().streamSimple(
      selected,
      { ...context(), messages: [...context().messages, first.message, toolResult(first.message)] },
      { apiKey: 'anthropic-secret' },
    ),
  );
  const replay = fixture.requests[1]!.body.messages;
  expect(replay[1].content[0]).toMatchObject({ type: 'thinking', signature: 'signed-reasoning' });
  expect(replay[2].content[0]).toMatchObject({
    type: 'tool_result',
    tool_use_id: 'toolu_1',
    is_error: false,
  });
  expect(replay[2].content[0].content[1].type).toBe('image');
});

it('streams Responses encrypted reasoning and function calls and carries their final signatures into the next HTTP request', async () => {
  const reasoning = {
    type: 'reasoning',
    id: 'rs_1',
    status: 'completed',
    summary: [{ type: 'summary_text', text: 'Inspect weather' }],
    encrypted_content: 'encrypted-final',
  };
  const call = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_r',
    name: 'weather',
    arguments: '{"city":"上海"}',
    status: 'completed',
  };
  const fixture = await server((_body, _request, response) =>
    send(
      response,
      [
        { type: 'response.created', response: { id: 'resp_1', model: 'gpt-serving' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'partial' },
        },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          summary_index: 0,
          delta: 'Inspect weather',
        },
        { type: 'response.output_item.done', output_index: 0, item: reasoning },
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: { ...call, arguments: '', status: 'in_progress' },
        },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"city":' },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: '"上海"}' },
        {
          type: 'response.function_call_arguments.done',
          output_index: 1,
          arguments: call.arguments,
        },
        { type: 'response.output_item.done', output_index: 1, item: call },
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            model: 'gpt-serving',
            status: 'completed',
            output: [reasoning, call],
            usage: {
              input_tokens: 20,
              output_tokens: 8,
              total_tokens: 28,
              input_tokens_details: { cached_tokens: 5 },
              output_tokens_details: { reasoning_tokens: 3 },
            },
          },
        },
      ],
      true,
    ),
  );
  const selected = model('openai-responses', fixture.baseUrl, 'openai');
  const first = await collect(
    openAIResponsesApi().streamSimple(selected, context(), {
      apiKey: 'responses-secret',
      reasoning: 'high',
      maxTokens: 2000,
    }),
  );
  expect(first.message.stopReason).toBe('toolUse');
  expect(first.message.responseId).toBe('resp_1');
  expect(first.message.content[0]).toMatchObject({
    type: 'thinking',
    thinking: 'Inspect weather',
    thinkingSignature: expect.stringContaining('encrypted-final'),
  });
  expect(first.message.content[1]).toMatchObject({
    type: 'toolCall',
    id: 'call_r',
    name: 'weather',
    arguments: { city: '上海' },
    thoughtSignature: expect.stringContaining('fc_1'),
  });
  expect(first.message.usage).toMatchObject({
    input: 15,
    cacheRead: 5,
    output: 8,
    reasoning: 3,
    totalTokens: 28,
  });
  expect(first.events.filter((event) => event.type === 'toolcall_end')).toHaveLength(1);
  expect(fixture.requests[0]!.body).toMatchObject({
    stream: true,
    store: false,
    max_output_tokens: 2000,
    reasoning: { effort: 'high', summary: 'auto' },
    include: ['reasoning.encrypted_content'],
  });
  await collect(
    openAIResponsesApi().streamSimple(
      selected,
      { ...context(), messages: [...context().messages, first.message, toolResult(first.message)] },
      { apiKey: 'responses-secret' },
    ),
  );
  const replay = fixture.requests[1]!.body.input;
  expect(replay.filter((item: Body) => item.type === 'reasoning')).toEqual([reasoning]);
  expect(replay.find((item: Body) => item.type === 'function_call')).toMatchObject({
    id: 'fc_1',
    call_id: 'call_r',
    name: 'weather',
    arguments: call.arguments,
  });
  expect(replay.find((item: Body) => item.type === 'function_call_output')).toEqual({
    type: 'function_call_output',
    call_id: 'call_r',
    output: [
      { type: 'input_text', text: 'Sunny' },
      { type: 'input_image', image_url: 'data:image/png;base64,c3Vubnk=', detail: 'auto' },
    ],
  });
});

it.each([
  ['openai-completions', openAICompletionsApi()],
  ['openai-responses', openAIResponsesApi()],
  ['anthropic-messages', anthropicMessagesApi()],
] as const)(
  'assembles image-bearing parallel tool results for %s and downgrades text-only models',
  async (api, provider) => {
    const fixture = await server((_body, _request, response) => send(response, completedChat()));
    const calls = fauxAssistantMessage(
      [fauxToolCall('first', {}, { id: 'call_1' }), fauxToolCall('second', {}, { id: 'call_2' })],
      { stopReason: 'toolUse' },
    );
    const transcript: Context = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', mimeType: 'image/png', data: 'dXNlcg==' },
          ],
          timestamp: 1,
        },
        calls,
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'first',
          isError: true,
          content: [
            { type: 'text', text: 'failed' },
            { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
          ],
          timestamp: 2,
        },
        {
          role: 'toolResult',
          toolCallId: 'call_2',
          toolName: 'second',
          isError: false,
          content: [{ type: 'text', text: 'second result' }],
          timestamp: 3,
        },
      ],
    };
    const selected = model(api, fixture.baseUrl);
    await collect(provider.streamSimple(selected, transcript, {}));
    const body = fixture.requests[0]!.body;
    if (api === 'openai-completions') {
      expect(body.messages.map((entry: Body) => entry.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'tool',
        'user',
      ]);
      expect(body.messages.slice(2, 4).map((entry: Body) => entry.tool_call_id)).toEqual([
        'call_1',
        'call_2',
      ]);
      expect(body.messages[4].content.at(-1).image_url.url).toBe('data:image/png;base64,aW1hZ2U=');
    } else if (api === 'openai-responses') {
      const results = body.input.filter((entry: Body) => entry.type === 'function_call_output');
      expect(results.map((entry: Body) => entry.call_id)).toEqual(['call_1', 'call_2']);
      expect(results[0].output.at(-1)).toMatchObject({
        type: 'input_image',
        image_url: 'data:image/png;base64,aW1hZ2U=',
      });
    } else {
      const content = body.messages.at(-1).content;
      expect(content.map((entry: Body) => entry.type)).toEqual([
        'tool_result',
        'tool_result',
        'text',
        'image',
      ]);
      expect(content[0].content.every((entry: Body) => entry.type === 'text')).toBe(true);
    }
    await collect(provider.streamSimple({ ...selected, input: ['text'] }, transcript, {}));
    const withoutVision = JSON.stringify(fixture.requests[1]!.body);
    expect(withoutVision).toContain('image omitted: model does not support images');
    expect(withoutVision).not.toContain('aW1hZ2U=');
    expect(withoutVision).not.toContain('dXNlcg==');
  },
);

it('pairs complete parallel calls on the affected OpenGateway route without changing other routes', () => {
  const assistant = fauxAssistantMessage(
    [fauxToolCall('first', {}, { id: 'call_1' }), fauxToolCall('second', {}, { id: 'call_2' })],
    { stopReason: 'toolUse' },
  );
  const results = [
    {
      role: 'toolResult' as const,
      toolCallId: 'call_1',
      toolName: 'first',
      isError: false,
      content: [{ type: 'text' as const, text: 'one' }],
      timestamp: 2,
    },
    {
      role: 'toolResult' as const,
      toolCallId: 'call_2',
      toolName: 'second',
      isError: false,
      content: [{ type: 'text' as const, text: 'two' }],
      timestamp: 3,
    },
  ];
  const transcript: Context = { messages: [assistant, ...results] };
  const before = structuredClone(transcript);
  const affected = {
    ...model('openai-responses', 'https://apis.opengateway.ai/v1'),
    id: 'deepseek/deepseek-v4.1-flash-ultrafast',
  };
  const sequence = (selected: Model, ctx = transcript) =>
    (openAIResponsesCountPayload(selected, ctx, {}).input as Body[]).map(
      (item) => `${item.type}:${item.call_id}`,
    );
  expect(sequence(affected)).toEqual([
    'function_call:call_1',
    'function_call_output:call_1',
    'function_call:call_2',
    'function_call_output:call_2',
  ]);
  expect(sequence({ ...affected, baseUrl: 'https://api.deepseek.com/v1' })).toEqual([
    'function_call:call_1',
    'function_call:call_2',
    'function_call_output:call_1',
    'function_call_output:call_2',
  ]);
  expect(sequence(affected, { messages: [assistant, results[0]!] })).toEqual([
    'function_call:call_1',
    'function_call:call_2',
    'function_call_output:call_1',
  ]);
  expect(transcript).toEqual(before);
});

it('classifies a streamed provider request rejection as a model API problem', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, [
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message:
            "An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. (insufficient tool messages following tool_calls message)",
        },
      },
    ]),
  );
  const result = await collect(
    openAIResponsesApi().streamSimple(model('openai-responses', fixture.baseUrl), context(), {
      maxRetries: 0,
    }),
  );
  expect(result.message.stopReason).toBe('error');
  expect(classifyAgentError(new Error(result.message.errorMessage ?? '')).code).toBe(
    'MODEL_PROTOCOL_MISMATCH',
  );
});

it('keeps a completed Responses error in the model API failure category', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, [
      {
        type: 'response.failed',
        response: {
          status: 'failed',
          error: {
            type: 'invalid_request_error',
            message: "An assistant message with 'tool_calls' must be followed by tool messages",
          },
        },
      },
    ]),
  );
  const result = await collect(
    openAIResponsesApi().streamSimple(model('openai-responses', fixture.baseUrl), context(), {
      maxRetries: 0,
    }),
  );
  expect(result.message.stopReason).toBe('error');
  expect(classifyAgentError(new Error(result.message.errorMessage ?? '')).code).toBe(
    'MODEL_PROTOCOL_MISMATCH',
  );
});

it('keeps Responses text phase/id in a replayable final signature without duplicating text', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_final', role: 'assistant', content: [] },
      },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Final ' },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'answer' },
      {
        type: 'response.output_text.done',
        output_index: 0,
        content_index: 0,
        text: 'Final answer',
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          type: 'message',
          id: 'msg_final',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: 'Final answer' }],
        },
      },
      {
        type: 'response.completed',
        response: { id: 'resp_text', status: 'completed', output: [] },
      },
    ]),
  );
  const result = await collect(
    openAIResponsesApi().streamSimple(model('openai-responses', fixture.baseUrl), context(), {}),
  );
  expect(result.message.content).toEqual([
    {
      type: 'text',
      text: 'Final answer',
      textSignature: JSON.stringify({ v: 1, id: 'msg_final', phase: 'final_answer' }),
    },
  ]);
  expect(result.events.filter((event) => event.type === 'text_end')).toHaveLength(1);
});

it('retries HTTP rate limits before streaming and honors request/response hooks and header suppression', async () => {
  const fixture = await server((_body, _request, response, index) => {
    if (index === 1) {
      response.writeHead(429, { 'retry-after': '0' });
      response.end('{"error":{"message":"retry"}}');
      return;
    }
    return send(response, completedChat());
  });
  let responseStatus = 0;
  const result = await collect(
    openAICompletionsApi().streamSimple(model('openai-completions', fixture.baseUrl), context(), {
      maxRetries: 1,
      onPayload: (body) => ({ ...(body as Body), custom: 'payload' }),
      onResponse: (response) => {
        responseStatus = response.status;
      },
    }),
  );
  expect(result.message.stopReason).toBe('stop');
  expect(fixture.requests).toHaveLength(2);
  expect(fixture.requests[1]!.body.custom).toBe('payload');
  expect(responseStatus).toBe(200);
});

it('retries a connection lost before HTTP response headers and succeeds without replaying any streamed output', async () => {
  const fixture = await server((_body, request, response, index) => {
    if (index === 1) {
      request.socket.destroy();
      return;
    }
    return send(response, completedChat('Recovered connection'));
  });
  const result = await collect(
    openAICompletionsApi().streamSimple(model('openai-completions', fixture.baseUrl), context(), {
      maxRetries: 1,
    }),
  );
  expect(fixture.requests).toHaveLength(2);
  expect(result.message).toMatchObject({
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Recovered connection' }],
  });
  expect(result.events.filter((event) => event.type === 'text_delta')).toHaveLength(1);
});

it.each([
  ['https://openrouter.ai/api/v1', 'host-thinker', { reasoning: { enabled: false } }],
  ['https://api.moonshot.ai/v1', 'host-thinker', { thinking: { type: 'disabled' } }],
  ['https://api.openai.com/v1', 'gpt-5', { max_completion_tokens: 1000 }],
  ['https://api.deepseek.com/v1', 'deepseek-flash', { thinking: { type: 'disabled' } }],
] as const)(
  'honors protocol-specific fields for a custom connection id at %s',
  async (baseUrl, id, expected) => {
    const fixture = await server((_body, _request, response) => send(response, completedChat()));
    const selected = { ...model('openai-completions', baseUrl, 'custom-connection-id'), id };
    const result = await collect(
      openAICompletionsApi().streamSimple(selected, context(), {
        maxTokens: 1000,
        reasoning: 'off',
        fetch: (_url, init) => fetch(`${fixture.baseUrl}/chat/completions`, init),
      }),
    );
    expect(result.message.stopReason).toBe('stop');
    expect(fixture.requests[0]!.body).toMatchObject(expected);
  },
);

it('retains partial output and reports a truncated stream as an error without replaying the HTTP request', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, [
      { choices: [{ index: 0, delta: { content: 'Partial' }, finish_reason: null }] },
    ]),
  );
  const result = await collect(
    openAICompletionsApi().streamSimple(model('openai-completions', fixture.baseUrl), context(), {
      maxRetries: 2,
    }),
  );
  expect(result.message).toMatchObject({
    stopReason: 'error',
    content: [{ type: 'text', text: 'Partial' }],
    errorMessage: expect.stringContaining('completion marker'),
  });
  expect(fixture.requests).toHaveLength(1);
});

it('does not turn malformed final tool arguments into an empty successful call', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, [
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'bad_call', function: { name: 'weather', arguments: '{"city":' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
      '[DONE]',
    ]),
  );
  const result = await collect(
    openAICompletionsApi().streamSimple(
      model('openai-completions', fixture.baseUrl),
      context(),
      {},
    ),
  );
  expect(result.message.stopReason).toBe('toolUse');
  expect(result.message.content).toContainEqual(
    expect.objectContaining({
      type: 'toolCall',
      id: 'bad_call',
      invalidArguments: expect.any(String),
    }),
  );
  expect(fixture.requests).toHaveLength(1);
});

it('reports incomplete Messages tool JSON without dispatch or replay', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, [
      { type: 'message_start', message: { id: 'msg', model: 'fixture' } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'call', name: 'weather', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"' },
      },
      { type: 'content_block_stop', index: 0 },
    ]),
  );
  const result = await collect(
    anthropicMessagesApi().streamSimple(model('anthropic-messages', fixture.baseUrl), context(), {
      maxRetries: 2,
    }),
  );
  expect(result.message.stopReason).toBe('error');
  expect(result.message.errorMessage).toContain('completion marker');
  expect(fixture.requests).toHaveLength(1);
});

it('returns the malformed tool argument reason to the same model and continues without dispatch', async () => {
  const fixture = await server((_body, _request, response, index) =>
    send(
      response,
      index === 1
        ? [
            { type: 'message_start', message: { id: 'msg-1', model: 'fixture' } },
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'bad-call', name: 'weather', input: {} },
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"' },
            },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
            { type: 'message_stop' },
          ]
        : [
            { type: 'message_start', message: { id: 'msg-2', model: 'fixture' } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'I will correct the tool arguments.' },
            },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
            { type: 'message_stop' },
          ],
    ),
  );
  const execute = vi.fn(async () => ({
    content: [{ type: 'text' as const, text: 'must not run' }],
    details: {},
  }));
  const selected = model('anthropic-messages', fixture.baseUrl);
  const agent = new Agent({
    initialState: {
      model: selected,
      tools: [
        {
          name: 'weather',
          label: 'Weather',
          description: 'Read weather',
          parameters: Type.Object({}),
          execute,
        },
      ],
    },
    streamFn: (model, context, options) =>
      anthropicMessagesApi().streamSimple(model, context, options),
  });
  await agent.prompt('Get the weather.');
  expect(execute).not.toHaveBeenCalled();
  expect(fixture.requests).toHaveLength(2);
  const reply = agent.state.messages.find((message) => message.role === 'toolResult');
  expect(reply).toMatchObject({
    toolCallId: 'bad-call',
    isError: true,
    content: [{ type: 'text', text: expect.stringContaining('TOOL_ARGUMENTS_INVALID:') }],
  });
  expect(JSON.stringify(fixture.requests[1]!.body.messages)).toContain('TOOL_ARGUMENTS_INVALID:');
  expect(JSON.stringify(fixture.requests[1]!.body.messages)).toContain('The tool was not executed');
  let parseReason = '';
  try {
    JSON.parse('{"city":"Paris"');
  } catch (error) {
    parseReason = error instanceof Error ? error.message : String(error);
  }
  const bodyMessages = fixture.requests[1]!.body.messages as Array<{
    content?: Array<{ type: string; content?: Array<{ text?: string }> }>;
  }>;
  const returned = bodyMessages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((part) => part.type === 'tool_result');
  expect(returned?.content?.[0]?.text).toContain(parseReason);
  expect(agent.state.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' });
});

it('aborts an in-flight HTTP body and preserves the partial output', async () => {
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const fixture = await server((_body, _request, response) => {
    response.on('close', resolveClosed);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(
      sseEvent({
        choices: [{ index: 0, delta: { content: 'Before cancellation' }, finish_reason: null }],
      }),
    );
  });
  const controller = new AbortController();
  const stream = openAICompletionsApi().streamSimple(
    model('openai-completions', fixture.baseUrl),
    context(),
    { signal: controller.signal },
  );
  for await (const event of stream)
    if (event.type === 'text_delta') controller.abort(new Error('Requested cancellation'));
  expect(await stream.result()).toMatchObject({
    stopReason: 'aborted',
    content: [{ type: 'text', text: 'Before cancellation' }],
  });
  await closed;
  expect(fixture.requests).toHaveLength(1);
});

it('closes the HTTP body when its event consumer stops early', async () => {
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const fixture = await server((_body, _request, response) => {
    response.on('close', resolveClosed);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(
      sseEvent({ choices: [{ index: 0, delta: { content: 'Visible' }, finish_reason: null }] }),
    );
  });
  const stream = openAICompletionsApi().streamSimple(
    model('openai-completions', fixture.baseUrl),
    context(),
    {},
  );
  for await (const event of stream) if (event.type === 'text_delta') break;
  await expect(stream.result()).rejects.toThrow();
  await closed;
  expect(fixture.requests).toHaveLength(1);
});

it('closes the in-flight HTTP body when the response hook fails', async () => {
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const fixture = await server((_body, _request, response) => {
    response.on('close', resolveClosed);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': response received\n\n');
  });
  const stream = openAICompletionsApi().streamSimple(
    model('openai-completions', fixture.baseUrl),
    context(),
    {
      onResponse: () => {
        throw new Error('Response observer failed');
      },
    },
  );
  expect(await stream.result()).toMatchObject({
    stopReason: 'error',
    errorMessage: 'Response observer failed',
  });
  await closed;
  expect(fixture.requests).toHaveLength(1);
});

it('converts a declared HTTP error to an error result without pretending it was a completion', async () => {
  const fixture = await server((_body, _request, response) => {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'No credential' } }));
  });
  const result = await collect(
    anthropicMessagesApi().streamSimple(model('anthropic-messages', fixture.baseUrl), context(), {
      maxRetries: 0,
    }),
  );
  expect(result.message).toMatchObject({
    stopReason: 'error',
    errorMessage: expect.stringContaining('401'),
  });
  expect(result.events.at(-1)?.type).toBe('error');
});

it('uses a Host-defined provider/model outside the finite builtin catalog through the real HTTP adapter', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, completedChat('Host model works')),
  );
  const entry: EffectiveModelConfig = {
    providerId: 'custom-host',
    modelId: 'model-not-in-any-builtin',
    displayName: 'Explicit Host Model',
    api: 'openai-completions',
    contextWindow: 90000,
    maxOutputTokens: 5000,
    input: ['text'],
    output: ['text'],
    capabilities: ['chat', 'tools'],
    reasoning: false,
    thinking: 'off',
    pricePerMillion: { input: 1, output: 2 },
    enabled: true,
    overridden: false,
  };
  const provider = createMiaoUserProvider(
    {
      id: 'custom-host',
      name: 'Custom Host',
      baseUrl: fixture.baseUrl,
      apiFormat: 'openai-completions',
      apiKey: 'owned-key',
      enabled: true,
    },
    [entry],
  );
  const models = createModels();
  models.setProvider(provider);
  const selected = models.getModel('custom-host', entry.modelId)!;
  const result = await models.completeSimple(selected, context(), { maxTokens: 100 });
  expect(result).toMatchObject({
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Host model works' }],
  });
  expect(fixture.requests[0]!.request.headers.authorization).toBe('Bearer owned-key');
  expect(fixture.requests[0]!.body.model).toBe(entry.modelId);
});

it('replays historical provider-native JSON signatures and composite tool identities without rewriting the transcript', async () => {
  const fixture = await server((_body, _request, response) => send(response, completedChat()));
  const selected = model('openai-completions', fixture.baseUrl, 'openrouter');
  const details = [{ type: 'reasoning.encrypted', index: 0, data: 'historical-signature' }];
  const old: AssistantMessage = {
    role: 'assistant',
    content: [
      {
        type: 'thinking',
        thinking: 'Historical reasoning',
        thinkingSignature: JSON.stringify(details),
      },
    ],
    api: selected.api,
    provider: selected.provider,
    model: selected.id,
    stopReason: 'stop',
    timestamp: 1,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  await collect(openAICompletionsApi().streamSimple(selected, { messages: [old] }, {}));
  expect(fixture.requests[0]!.body.messages[0].reasoning_details).toEqual(details);
  const responseFixture = await server((_body, _request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: 'resp_ok', status: 'completed', output: [] }));
  });
  const responseModel = model('openai-responses', responseFixture.baseUrl, 'openai');
  const reasoning = {
    type: 'reasoning',
    id: 'rs_old',
    summary: [{ type: 'summary_text', text: 'Old thought' }],
    encrypted_content: 'encrypted-old',
  };
  const previous: AssistantMessage = {
    ...old,
    api: responseModel.api,
    provider: responseModel.provider,
    model: responseModel.id,
    content: [
      { type: 'thinking', thinking: 'Old thought', thinkingSignature: JSON.stringify(reasoning) },
      { type: 'toolCall', id: 'call_old|fc_old', name: 'weather', arguments: { city: 'Paris' } },
      { type: 'text', text: 'Old answer', textSignature: 'msg_old' },
    ],
  };
  await collect(
    openAIResponsesApi().streamSimple(
      responseModel,
      { messages: [previous, toolResult(previous)] },
      {},
    ),
  );
  expect(responseFixture.requests[0]!.body.input).toEqual(
    expect.arrayContaining([
      reasoning,
      expect.objectContaining({ type: 'function_call', id: 'fc_old', call_id: 'call_old' }),
      expect.objectContaining({ type: 'message', id: 'msg_old' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_old' }),
    ]),
  );
  expect(previous.content[1]).toMatchObject({ id: 'call_old|fc_old' });
});

it('keeps builtin registration finite and resolves additional models only from the supplied Host catalog', () => {
  expect(
    anthropicProvider()
      .getModels()
      .map((entry) => entry.id),
  ).toEqual(['claude-3-5-haiku-latest']);
  expect(
    openaiProvider()
      .getModels()
      .map((entry) => entry.id),
  ).toEqual(['gpt-4o-mini']);
  expect(openrouterProvider().getModels()).toEqual([]);
  expect(
    moonshotaiProvider()
      .getModels()
      .map((entry) => entry.id),
  ).toEqual(['kimi-k2-turbo-preview']);
  const registry = new ProviderRegistry();
  registry.registerBuiltins();
  const plain = registry.buildModels();
  expect(plain.getModel('openrouter', 'arbitrary-model')).toBeUndefined();
  const explicit: EffectiveModelConfig = {
    providerId: 'openrouter',
    modelId: 'explicit-host-model',
    displayName: 'Explicit',
    api: 'openai-completions',
    contextWindow: 100000,
    maxOutputTokens: 5000,
    input: ['text'],
    output: ['text'],
    capabilities: ['chat'],
    reasoning: false,
    thinking: 'off',
    pricePerMillion: { input: 0.2, output: 0.5 },
    enabled: true,
    overridden: false,
  };
  expect(
    registry.buildModels([explicit]).getModel('openrouter', 'explicit-host-model'),
  ).toMatchObject({ id: 'explicit-host-model', contextWindow: 100000, maxTokens: 5000 });
});

it('rejects a stream that answers a Chat Completions request in the Messages protocol', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, [
      '{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_example_1","name":"store_binding_get","input":{}}}',
      '{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"action\\":\\"list\\"}"}}',
      '{"choices":[{"delta":{"content":""},"finish_reason":"stop","index":0}],"id":"chatcmpl-example","object":"chat.completion.chunk"}',
      '[DONE]',
    ]),
  );
  const result = await collect(
    openAICompletionsApi().streamSimple(model('openai-completions', fixture.baseUrl), context(), {
      maxRetries: 0,
    }),
  );
  expect(result.message.stopReason).toBe('error');
  expect(result.events.at(-1)?.type).toBe('error');
  expect(result.message.content).not.toContainEqual(expect.objectContaining({ type: 'toolCall' }));
  expect(classifyAgentError(new Error(result.message.errorMessage ?? '')).code).toBe(
    'MODEL_PROTOCOL_MISMATCH',
  );
  expect(fixture.requests).toHaveLength(1);
});

it('fails a stream that switches protocol after a complete call without emitting a finished call', async () => {
  const fixture = await server((_body, _request, response) =>
    send(response, [
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  function: { name: 'weather', arguments: '{"city":"上海"}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    ]),
  );
  const result = await collect(
    openAICompletionsApi().streamSimple(model('openai-completions', fixture.baseUrl), context(), {
      maxRetries: 0,
    }),
  );
  // The call stays partial: no toolcall_end means the loop never receives an executable call.
  expect(result.events.filter((event) => event.type === 'toolcall_end')).toHaveLength(0);
  expect(result.message.stopReason).toBe('error');
  expect(classifyAgentError(new Error(result.message.errorMessage ?? '')).code).toBe(
    'MODEL_PROTOCOL_MISMATCH',
  );
});

it('keeps an oversized request body distinct from an unavailable provider and does not retry it', async () => {
  const fixture = await server((_body, _request, response) => {
    response.writeHead(413, { 'content-type': 'text/plain' });
    response.end('Failed to buffer the request body: length limit exceeded');
  });
  const result = await collect(
    openAICompletionsApi().streamSimple(model('openai-completions', fixture.baseUrl), context(), {
      maxRetries: 2,
    }),
  );
  expect(result.message.stopReason).toBe('error');
  expect(fixture.requests).toHaveLength(1);
  expect(classifyAgentError(new Error(result.message.errorMessage ?? ''))).toMatchObject({
    code: 'REQUEST_TOO_LARGE',
    details: { httpStatus: 413 },
  });
});
