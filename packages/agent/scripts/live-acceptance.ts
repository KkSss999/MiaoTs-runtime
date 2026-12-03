import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  Type,
  openAICompletionsApi,
  openAIResponsesApi,
  anthropicMessagesApi,
  type Model,
  type Context,
  type SimpleStreamOptions,
  type AssistantMessage,
  type Message,
} from '../src/model/native';
import { loadLocalEnv } from './load-env';
loadLocalEnv();
const key = process.env.DEEPSEEK_API_KEY;
assert(key, 'DEEPSEEK_API_KEY must be configured for live acceptance.');
const adapters = {
  'openai-completions': openAICompletionsApi(),
  'openai-responses': openAIResponsesApi(),
  'anthropic-messages': anthropicMessagesApi(),
};
const selected = process.argv.find((arg) => arg.startsWith('--protocol='))?.split('=')[1];
const protocols = Object.keys(adapters).filter((id) => !selected || id === selected) as Array<
  keyof typeof adapters
>;
assert(protocols.length, 'Unknown requested protocol');
const focus = process.argv
  .find((arg) => arg.startsWith('--scenario='))
  ?.split('=')[1]
  ?.split(',');
const report: Array<Record<string, unknown>> = [];
function clean(error: unknown) {
  let text = error instanceof Error ? error.message : String(error);
  for (const value of [key, process.env.OPENROUTER_API_KEY])
    if (value) text = text.split(value).join('[REDACTED]');
  return text;
}
function png() {
  const crc = (bytes: Buffer) => {
    let v = 0xffffffff;
    for (const b of bytes) {
      v ^= b;
      for (let j = 0; j < 8; j++) v = (v >>> 1) ^ (v & 1 ? 0xedb88320 : 0);
    }
    return (v ^ 0xffffffff) >>> 0;
  };
  const chunk = (name: string, data: Buffer) => {
    const type = Buffer.from(name),
      size = Buffer.alloc(4),
      sum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc(Buffer.concat([type, data])));
    return Buffer.concat([size, type, data, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(64, 0);
  header.writeUInt32BE(64, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc(64 * (1 + 64 * 3));
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) rows[y * 193 + 1 + x * 3] = 255;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}
const user = (content: string | Message['content']): Message =>
  ({ role: 'user', content, timestamp: Date.now() }) as Message;
async function protocol(api: keyof typeof adapters) {
  const model: Model = {
    id: 'deepseek-flash',
    provider: 'deepseek',
    api,
    name: 'DeepSeek Flash live acceptance',
    baseUrl:
      api === 'anthropic-messages'
        ? 'https://api.deepseek.com/anthropic'
        : 'https://api.deepseek.com',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 1048576,
    maxTokens: 8192,
    thinkingLevelMap: { off: 'none' },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let calls = 0;
  async function call(context: Context, options: SimpleStreamOptions = {}) {
    calls++;
    const events: string[] = [],
      statuses: number[] = [];
    const stream = adapters[api].streamSimple(model, context, {
      apiKey: key,
      reasoning: 'off',
      maxTokens: 512,
      maxRetries: 0,
      timeoutMs: 60000,
      ...options,
      onResponse: async (response) => {
        statuses.push(response.status);
        await options.onResponse?.(response, model);
      },
    });
    for await (const event of stream) events.push(event.type);
    const message = await stream.result();
    return { message, events, statuses };
  }
  const text = (message: AssistantMessage) =>
    message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
  async function scenario(name: string, work: () => Promise<unknown>) {
    if (focus && !focus.includes(name)) return;
    const started = Date.now();
    try {
      const evidence = await work();
      report.push({
        protocol: api,
        scenario: name,
        passed: true,
        durationMs: Date.now() - started,
        evidence,
      });
      console.log(`PASS ${api} ${name}`);
    } catch (error) {
      report.push({
        protocol: api,
        scenario: name,
        passed: false,
        durationMs: Date.now() - started,
        error: clean(error),
      });
      console.log(`FAIL ${api} ${name}: ${clean(error)}`);
    }
  }
  await scenario('stream-text-usage', async () => {
    const value = await call({
      systemPrompt: 'Follow the requested exact output.',
      messages: [user('What is 6 multiplied by 7? Reply only the integer.')],
    });
    assert.equal(value.message.stopReason, 'stop', value.message.errorMessage);
    assert.equal(text(value.message).trim(), '42');
    assert(value.events.includes('text_delta'));
    assert(value.message.usage.totalTokens > 0);
    return { events: value.events.length, usage: value.message.usage };
  });
  await scenario('tool-roundtrip', async () => {
    const tools = [
      {
        name: 'lookup_answer',
        description: 'Read the opaque answer from the test authority.',
        parameters: Type.Object({ id: Type.String() }, { additionalProperties: false }),
      },
    ];
    const messages: Message[] = [
      user(
        'Call lookup_answer with id "acceptance", then output exactly the answer returned by the tool. Do not guess the opaque answer.',
      ),
    ];
    const first = await call({ messages, tools }, { toolChoice: 'required' });
    assert.equal(first.message.stopReason, 'toolUse', first.message.errorMessage);
    const calls = first.message.content.filter((part) => part.type === 'toolCall');
    assert.equal(calls.length, 1);
    const tool = calls[0]!;
    assert.equal(tool.name, 'lookup_answer');
    assert.equal(tool.arguments.id, 'acceptance');
    messages.push(first.message, {
      role: 'toolResult',
      toolCallId: tool.id,
      toolName: tool.name,
      content: [{ type: 'text', text: 'MIAO_OPAQUE_7391' }],
      isError: false,
      timestamp: Date.now(),
    });
    const second = await call({ messages, tools }, { toolChoice: 'none' });
    assert.equal(second.message.stopReason, 'stop', second.message.errorMessage);
    assert.match(text(second.message), /MIAO_OPAQUE_7391/);
    return { toolCallId: tool.id, usage: second.message.usage };
  });
  await scenario('thinking-tool-continuation', async () => {
    const tools = [
      {
        name: 'get_number',
        description: 'Return the stored number for a key.',
        parameters: Type.Object({ key: Type.String() }, { additionalProperties: false }),
      },
    ];
    const messages: Message[] = [
      user(
        'Think briefly, then call get_number with key "proof". You must use this tool before answering. After it returns, output only its returned value.',
      ),
    ];
    const first = await call(
      { messages, tools },
      { reasoning: 'low', maxTokens: 4096, toolChoice: 'auto' },
    );
    assert.equal(first.message.stopReason, 'toolUse', first.message.errorMessage);
    const tool = first.message.content.find((part) => part.type === 'toolCall');
    assert(tool && tool.type === 'toolCall');
    assert(
      first.message.content.some((part) => part.type === 'thinking' && part.thinking.length > 0),
      'Thinking content was not retained',
    );
    messages.push(first.message, {
      role: 'toolResult',
      toolCallId: tool.id,
      toolName: tool.name,
      content: [{ type: 'text', text: '48273' }],
      isError: false,
      timestamp: Date.now(),
    });
    const second = await call(
      { messages, tools },
      { reasoning: 'low', maxTokens: 4096, toolChoice: 'auto' },
    );
    assert.equal(second.message.stopReason, 'stop', second.message.errorMessage);
    assert.match(text(second.message), /48273/);
    return {
      thinkingCharacters: first.message.content.reduce(
        (sum, part) => sum + (part.type === 'thinking' ? part.thinking.length : 0),
        0,
      ),
      usage: second.message.usage,
    };
  });
  await scenario('image-input', async () => {
    const value = await call({
      messages: [
        user([
          {
            type: 'text',
            text: 'What is the dominant color in the image? Reply only RED, GREEN, or BLUE.',
          },
          { type: 'image', data: png(), mimeType: 'image/png' },
        ]),
      ],
    });
    assert.equal(value.message.stopReason, 'stop', value.message.errorMessage);
    assert.match(text(value.message).trim(), /^RED[.!]?$/i);
    return { usage: value.message.usage };
  });
  await scenario('cancel-after-http-dispatch', async () => {
    const controller = new AbortController();
    const value = await call(
      { messages: [user('List all integers from 1 to 10000.')] },
      {
        signal: controller.signal,
        onResponse: () => controller.abort(new Error('Acceptance cancellation')),
      },
    );
    assert.equal(value.statuses[0], 200);
    assert.equal(value.message.stopReason, 'aborted');
    return { stopReason: value.message.stopReason };
  });
  await scenario('invalid-credential-rejected', async () => {
    const value = await call(
      { messages: [user('Reply OK.')] },
      { apiKey: 'invalid-acceptance-credential' },
    );
    assert.equal(value.message.stopReason, 'error');
    assert(
      value.statuses.some((status) => status === 401 || status === 403),
      value.message.errorMessage,
    );
    return { status: value.statuses[0] };
  });
  return calls;
}
await Promise.all(protocols.map(protocol));
const reportDir = fileURLToPath(new URL('../../../artifacts/acceptance/', import.meta.url));
mkdirSync(reportDir, { recursive: true });
writeFileSync(
  `${reportDir}/deepseek-live${selected ? '-' + selected : ''}${focus ? '-focused' : ''}.json`,
  JSON.stringify(
    {
      model: 'deepseek-flash',
      pricing:
        'Not assessed; model price fields are placeholders. Usage tokens are provider reported.',
      at: new Date().toISOString(),
      results: report,
    },
    null,
    2,
  ) + '\n',
);
const failed = report.filter((item) => !item.passed);
console.log(`Live acceptance: ${report.length - failed.length}/${report.length} passed`);
if (failed.length) process.exitCode = 1;
