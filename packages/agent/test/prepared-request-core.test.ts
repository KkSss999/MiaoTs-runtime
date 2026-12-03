import { describe, expect, it, vi } from './vitest-compat';
import {
  Agent,
  bindPreparedAgentRequestWire,
  captureToolAuthorizations,
  serializePreparedAgentRequest,
  toolDescriptor,
  convertToLlm,
  type AgentMessage,
  type AgentTool,
  type PrepareAgentRequestInput,
  type PreparedAgentRequest,
} from '../src/core';
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  Type,
  type Context,
  type Model,
} from '../src/model/native';

const model: Model = {
  id: 'prepared',
  name: 'Prepared model',
  provider: 'fixture',
  api: 'fixture',
  baseUrl: '',
  reasoning: false,
  input: ['text'],
  contextWindow: 8192,
  maxTokens: 512,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const result = { content: [{ type: 'text' as const, text: 'done' }], details: {} };
const tool = (name: string): AgentTool => ({
  name,
  label: name,
  description: name,
  parameters: Type.Object({}),
  execute: vi.fn(async () => result),
});
const reply = (message: ReturnType<typeof fauxAssistantMessage>) => {
  const output = createAssistantMessageEventStream();
  output.push({
    type: 'done',
    reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
    message,
  });
  return output;
};

describe('Core consumes a prepared request', () => {
  it('uses the prepared projection and handler subset once per turn while preserving raw transcript', async () => {
    const allowed = tool('allowed'),
      withheld = tool('withheld');
    const transformContext = vi.fn(async (messages: AgentMessage[]) => messages);
    const convert = vi.fn((messages: AgentMessage[]) => convertToLlm(messages));
    const requests: Context[] = [];
    const histories: Array<readonly AgentMessage[]> = [];
    const prepareRequest = vi.fn(async (input: PrepareAgentRequestInput) => {
      histories.push(structuredClone(input.messages));
      return {
        context: {
          systemPrompt: 'prepared policy',
          messages: [{ role: 'user' as const, content: 'derived view', timestamp: 100 }],
          tools: [toolDescriptor(allowed)],
        },
        tools: [allowed],
        maxOutputTokens: 64,
      };
    });
    const agent = new Agent({
      initialState: { model, systemPrompt: 'raw policy', tools: [allowed, withheld] },
      transformContext,
      convertToLlm: convert,
      prepareRequest,
      streamFn: (_route, context, options) => {
        expect(options?.maxTokens).toBe(64);
        requests.push(context);
        return reply(
          requests.length === 1
            ? fauxAssistantMessage(
                [
                  fauxToolCall('allowed', {}, { id: 'yes' }),
                  fauxToolCall('withheld', {}, { id: 'no' }),
                ],
                { stopReason: 'toolUse' },
              )
            : fauxAssistantMessage('finished'),
        );
      },
      prepareNextTurnWithContext: (turn) => ({
        context: {
          ...turn.context,
          messages: [{ role: 'user', content: 'projected turn update', timestamp: 200 }],
        },
      }),
    });
    await agent.prompt('raw user request');
    expect(prepareRequest).toHaveBeenCalledTimes(2);
    expect(transformContext).not.toHaveBeenCalled();
    expect(convert).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      systemPrompt: 'prepared policy',
      messages: [{ content: 'derived view' }],
      tools: [{ name: 'allowed' }],
    });
    expect(allowed.execute).toHaveBeenCalledTimes(1);
    expect(withheld.execute).not.toHaveBeenCalled();
    expect(agent.state.messages[0]).toMatchObject({ role: 'user', content: 'raw user request' });
    expect(agent.state.messages.filter((message) => message.role === 'toolResult')).toMatchObject([
      { toolCallId: 'yes', isError: false },
      { toolCallId: 'no', isError: true },
    ]);
    expect(JSON.stringify(agent.state.messages)).not.toContain('derived view');
    expect(JSON.stringify(agent.state.messages)).not.toContain('projected turn update');
    expect(JSON.stringify(histories[1])).toContain('raw user request');
  });

  it('rejects a forged handler or schema before invoking a model', async () => {
    const authorized = tool('read');
    const foreign = { ...authorized, execute: vi.fn(async () => result) };
    const streamFn = vi.fn(() => reply(fauxAssistantMessage('must not run')));
    const agent = new Agent({
      initialState: { model, tools: [authorized] },
      streamFn,
      prepareRequest: async () => ({
        context: { messages: [], tools: [toolDescriptor(authorized)] },
        tools: [foreign],
      }),
    });
    await expect(agent.prompt('read')).rejects.toThrow('CONTEXT_PREPARATION_TOOL_UNAUTHORIZED');
    expect(streamFn).not.toHaveBeenCalled();
    expect(foreign.execute).not.toHaveBeenCalled();
  });

  it('refuses a tool revoked after preparation but before its dispatch', async () => {
    const authorized = tool('read');
    let requests = 0;
    const agent = new Agent({
      initialState: { model, tools: [authorized] },
      prepareRequest: async () => ({
        context: { messages: [], tools: [toolDescriptor(authorized)] },
        tools: [authorized],
      }),
      streamFn: () => {
        if (++requests === 1) {
          agent.state.tools = [];
          return reply(
            fauxAssistantMessage(fauxToolCall('read', {}, { id: 'revoked' }), {
              stopReason: 'toolUse',
            }),
          );
        }
        return reply(fauxAssistantMessage('finished'));
      },
      shouldStopAfterTurn: () => true,
    });
    await agent.prompt('read');
    expect(authorized.execute).not.toHaveBeenCalled();
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: 'toolResult',
      toolCallId: 'revoked',
      isError: true,
    });
  });

  it('keeps a prepared output allowance within the actual model hard cap', async () => {
    const agent = new Agent({
      initialState: { model, tools: [] },
      prepareRequest: async () => ({
        context: { messages: [], tools: [] },
        tools: [],
        maxOutputTokens: 4096,
      }),
      streamFn: (route, _context, options) => {
        expect(route.maxTokens).toBe(512);
        expect(options?.maxTokens).toBe(512);
        return reply(fauxAssistantMessage('finished'));
      },
    });
    await agent.prompt('work');
  });

  it('rechecks handler authority after an asynchronous preflight before dispatch', async () => {
    const authorized = tool('read');
    const agent = new Agent({
      initialState: { model, tools: [authorized] },
      prepareRequest: async () => ({
        context: { messages: [], tools: [toolDescriptor(authorized)] },
        tools: [authorized],
      }),
      beforeToolCall: async () => {
        agent.state.tools = [];
        return undefined;
      },
      streamFn: () =>
        reply(
          fauxAssistantMessage(fauxToolCall('read', {}, { id: 'revoked-in-preflight' }), {
            stopReason: 'toolUse',
          }),
        ),
      shouldStopAfterTurn: () => true,
    });
    await agent.prompt('work');
    expect(authorized.execute).not.toHaveBeenCalled();
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: 'toolResult',
      isError: true,
      content: [
        { type: 'text', text: expect.stringContaining('CONTEXT_PREPARATION_TOOL_REVOKED') },
      ],
    });
  });

  it('uses the same model and thinking snapshots for preparation and dispatch during a concurrent update', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let preparing!: () => void;
    const started = new Promise<void>((resolve) => {
      preparing = resolve;
    });
    const agent = new Agent({
      initialState: { model, tools: [], thinkingLevel: 'low' },
      prepareRequest: async (input) => {
        preparing();
        await gate;
        expect(input.model.id).toBe('prepared');
        expect(input.thinkingLevel).toBe('low');
        return { context: { messages: [] }, tools: [] };
      },
      streamFn: (route, _context, options) => {
        expect(route.id).toBe('prepared');
        expect(options?.reasoning).toBe('low');
        return reply(fauxAssistantMessage('finished'));
      },
    });
    const running = agent.prompt('work');
    await started;
    agent.state.model = { ...model, id: 'next-model' };
    agent.state.thinkingLevel = 'high';
    release();
    await running;
    expect(agent.state.model.id).toBe('next-model');
    expect(agent.state.thinkingLevel).toBe('high');
  });
});

describe('prepared request wire binding', () => {
  it('serializes only descriptors and binds the receiver own authorized handler', () => {
    const authorized = tool('read');
    const prepared: PreparedAgentRequest = {
      context: { messages: [], tools: [toolDescriptor(authorized)] },
      tools: [authorized],
      maxOutputTokens: 64,
      manifest: [{ id: 'policy', version: 1 }],
      snapshot: { version: 1, contextHash: 'context' },
    };
    const wire = serializePreparedAgentRequest(prepared);
    expect(wire).toMatchObject({
      preparationProtocol: 1,
      toolNames: ['read'],
      maxOutputTokens: 64,
      manifest: prepared.manifest,
      snapshot: prepared.snapshot,
    });
    expect(JSON.stringify(wire)).not.toContain('execute');
    const bound = bindPreparedAgentRequestWire(wire, captureToolAuthorizations([authorized]));
    expect(bound.tools[0]).toBe(authorized);
    expect(bound.maxOutputTokens).toBe(64);
  });

  it('rejects unknown tools, altered schemas and a self-inconsistent tool hash', () => {
    const authorized = tool('read');
    const wire = serializePreparedAgentRequest({
      context: { messages: [], tools: [toolDescriptor(authorized)] },
      tools: [authorized],
    });
    const bindings = captureToolAuthorizations([authorized]);
    expect(() =>
      bindPreparedAgentRequestWire({ ...wire, toolSchemaHash: 'forged' }, bindings),
    ).toThrow('CONTEXT_PREPARATION_TOOL_SET_MISMATCH');
    const unknown = tool('foreign');
    expect(() =>
      bindPreparedAgentRequestWire(
        serializePreparedAgentRequest({
          context: { messages: [], tools: [toolDescriptor(unknown)] },
          tools: [unknown],
        }),
        bindings,
      ),
    ).toThrow('CONTEXT_PREPARATION_TOOL_UNAUTHORIZED');
    const changed = { ...authorized, parameters: Type.Object({ required: Type.String() }) };
    expect(() =>
      bindPreparedAgentRequestWire(
        serializePreparedAgentRequest({
          context: { messages: [], tools: [toolDescriptor(changed)] },
          tools: [changed],
        }),
        bindings,
      ),
    ).toThrow('CONTEXT_PREPARATION_TOOL_UNAUTHORIZED');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid output allowance at bind and serialization: %s',
    (maxOutputTokens) => {
      const authorized = tool('read');
      const prepared: PreparedAgentRequest = {
        context: { messages: [], tools: [toolDescriptor(authorized)] },
        tools: [authorized],
      };
      const wire = serializePreparedAgentRequest(prepared),
        bindings = captureToolAuthorizations([authorized]);
      expect(() => serializePreparedAgentRequest({ ...prepared, maxOutputTokens })).toThrow(
        'CONTEXT_PREPARATION_OUTPUT_LIMIT_INVALID',
      );
      expect(() => bindPreparedAgentRequestWire({ ...wire, maxOutputTokens }, bindings)).toThrow(
        'CONTEXT_PREPARATION_OUTPUT_LIMIT_INVALID',
      );
    },
  );
});
