import { describe, expect, it, vi } from './vitest-compat';
import {
  Type,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  type Api,
  type AssistantMessage,
  type Model,
} from '../src/model/native/index';
import {
  Agent,
  convertToLlm,
  estimateContextTokens,
  estimateTokens,
  type AgentEvent,
  type AgentMessage,
  type AgentOptions,
  type AgentTool,
} from '../src/core';

const model: Model<Api> = {
  id: 'test',
  name: 'Test',
  api: 'openai-completions',
  provider: 'openai',
  baseUrl: '',
  reasoning: false,
  input: ['text', 'image'],
  contextWindow: 8192,
  maxTokens: 512,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const result = { content: [{ type: 'text' as const, text: 'completed' }], details: {} };
const message = (id: string, name = 'read', args = { id: 1 }) =>
  fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: 'toolUse' });
function streamed(message: AssistantMessage, start = true) {
  const stream = createAssistantMessageEventStream();
  if (start) stream.push({ type: 'start', partial: message });
  if (message.stopReason === 'error' || message.stopReason === 'aborted')
    stream.push({ type: 'error', reason: message.stopReason, error: message });
  else stream.push({ type: 'done', reason: message.stopReason, message });
  return stream;
}
function fixture(
  tools: AgentTool[],
  replies: AssistantMessage[],
  options: Partial<AgentOptions> = {},
) {
  let index = 0;
  return new Agent({
    initialState: { model, tools },
    streamFn: () => streamed(replies[index++] ?? fauxAssistantMessage('done')),
    ...options,
  });
}
function tool(execute: AgentTool['execute'], extra: Partial<AgentTool> = {}): AgentTool {
  return {
    name: 'read',
    label: 'Read',
    description: 'Read',
    parameters: Type.Object({ id: Type.Integer() }),
    execute,
    ...extra,
  };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('native Core lifecycle', () => {
  it('excludes an undispatched partial call from the next provider context while retaining the transcript', async () => {
    const incomplete = {
      ...message('partial', 'read'),
      stopReason: 'error' as const,
      errorMessage: 'stream interrupted',
    };
    const observed: AgentOptions['initialState']['messages'][] = [];
    const execute = vi.fn(async () => result);
    let call = 0;
    const agent = new Agent({
      initialState: { model, tools: [tool(execute)] },
      streamFn: (_model, context) => {
        observed.push(context.messages);
        return streamed(call++ === 0 ? incomplete : fauxAssistantMessage('continued'));
      },
    });
    await agent.prompt('first');
    await agent.prompt('continue');
    expect(execute).not.toHaveBeenCalled();
    expect(agent.state.messages).toContainEqual(incomplete);
    expect(
      observed[1]?.some((item) => item.role === 'assistant' && item.stopReason === 'error'),
    ).toBe(false);
    expect(agent.state.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' });
  });

  it('runs a granted subtool through the current tool policy and stops after a refusal', async () => {
    const execute = vi.fn(async () => result);
    const before = vi.fn(
      async ({ toolCall, args }: Parameters<NonNullable<AgentOptions['beforeToolCall']>>[0]) => {
        if (toolCall.name === 'read' && (args as { id: number }).id === 2)
          return { block: true, reason: 'Denied by the host' };
      },
    );
    const after = vi.fn(async () => undefined);
    const agent = fixture(
      [
        tool(execute),
        tool(
          async (_id, _args, _signal, _update, invoke) => {
            await expect(invoke!('undeclared', {})).rejects.toThrow('SUBTOOL_INVOCATION_REFUSED');
            expect(await invoke!('read', { id: 1 })).toMatchObject({ isError: false });
            expect(await invoke!('read', { id: 2 })).toMatchObject({ isError: true });
            await expect(invoke!('read', { id: 3 })).rejects.toThrow('SUBTOOL_INVOCATION_REFUSED');
            return result;
          },
          { name: 'program', subtools: ['read'] },
        ),
      ],
      [message('outer', 'program'), fauxAssistantMessage('done')],
      {
        beforeToolCall: before,
        afterToolCall: after,
      },
    );
    await agent.prompt('read');
    expect(execute).toHaveBeenCalledOnce();
    expect(before.mock.calls.map(([value]) => value.toolCall.id)).toEqual([
      'outer',
      'sub_outer_1',
      'sub_outer_2',
    ]);
    expect(after).toHaveBeenCalledTimes(3);
    expect(agent.state.messages.filter((value) => value.role === 'toolResult')).toHaveLength(1);
  });
  it('feeds a tool timeout back to the model instead of ending the conversation', async () => {
    const execute = vi.fn(async () => {
      throw new Error('TOOL_TIMEOUT');
    });
    const agent = fixture(
      [tool(execute)],
      [message('timeout'), fauxAssistantMessage('The tool timed out; I can continue.')],
    );
    await agent.prompt('read');
    expect(agent.state.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'toolResult', toolCallId: 'timeout', isError: true }),
        expect.objectContaining({ role: 'assistant', stopReason: 'stop' }),
      ]),
    );
  });
  it('returns the actual tool failure message to the model while continuing the same conversation', async () => {
    const reason =
      'PAGE_NOT_READY: This tab has not committed a document yet. Wait and observe again.';
    const execute = vi.fn(async () => {
      throw new Error(reason);
    });
    const observed: AgentOptions['initialState']['messages'][] = [];
    const replies = [message('call'), fauxAssistantMessage('I will wait for the page.')];
    let index = 0;
    const agent = new Agent({
      initialState: { model, tools: [tool(execute)] },
      streamFn: (_model, context) => {
        observed.push(structuredClone(context.messages));
        return streamed(replies[index++]!);
      },
    });
    await agent.prompt('read');
    expect(execute).toHaveBeenCalledOnce();
    expect(observed).toHaveLength(2);
    expect(observed[1]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'toolResult',
          toolCallId: 'call',
          isError: true,
          content: [{ type: 'text', text: reason }],
        }),
      ]),
    );
    expect(agent.state.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' });
  });

  it('persists a context-overflow assistant attempt before one fresh request retry', async () => {
    const overflow = {
      ...fauxAssistantMessage(''),
      stopReason: 'error' as const,
      errorMessage: 'CONTEXT_TOO_LARGE',
    };
    const retry = vi.fn(async () => true);
    const agent = fixture([], [overflow, fauxAssistantMessage('completed after compaction')], {
      retryAfterError: retry,
    });
    const ends: AgentEvent[] = [];
    agent.subscribe((event) => {
      if (event.type === 'turn_end') ends.push(event);
    });
    await agent.prompt('preserve the original task');
    expect(retry).toHaveBeenCalledOnce();
    expect(ends).toHaveLength(2);
    expect(
      agent.state.messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.stopReason),
    ).toEqual(['error', 'stop']);
    expect(agent.state.messages.filter((message) => message.role === 'user')).toHaveLength(1);
  });

  it('allows at most one early length retry and adds no synthetic user message', async () => {
    const retry = vi.fn(async () => true);
    const replies = [
      { ...fauxAssistantMessage('first partial'), stopReason: 'length' as const },
      { ...fauxAssistantMessage('second partial'), stopReason: 'length' as const },
      fauxAssistantMessage('must not be requested'),
    ];
    const agent = fixture([], replies, { retryAfterLength: retry });
    await agent.prompt('complete this task');
    expect(retry).toHaveBeenCalledOnce();
    expect(agent.state.messages.filter((message) => message.role === 'assistant')).toHaveLength(2);
    expect(agent.state.messages.filter((message) => message.role === 'user')).toHaveLength(1);
  });

  it('rejects token-limit tool arguments before dispatch and pairs the rejected call', async () => {
    const execute = vi.fn(async () => result);
    const reply = { ...message('truncated'), stopReason: 'length' as const };
    const agent = fixture([tool(execute)], [reply]);
    await agent.prompt('read');
    expect(execute).not.toHaveBeenCalled();
    expect(agent.state.messages.filter((message) => message.role === 'toolResult')).toMatchObject([
      {
        toolCallId: 'truncated',
        isError: true,
        content: [{ text: expect.stringContaining('TOOL_CALL_TRUNCATED') }],
      },
    ]);
  });

  it('drains started calls and preserves their receipts when a listener fails during finalization', async () => {
    const gates = [deferred(), deferred()];
    const execute = vi.fn(async (_callId: string, args: { id: number }) => {
      await gates[args.id]!.promise;
      return { ...result, details: { atomicReceipt: { effect: 'unknown', id: args.id } } };
    });
    const reply = fauxAssistantMessage(
      [
        fauxToolCall('read', { id: 0 }, { id: 'zero' }),
        fauxToolCall('read', { id: 1 }, { id: 'one' }),
      ],
      { stopReason: 'toolUse' },
    );
    const agent = fixture([tool(execute)], [reply]);
    const observed: AgentEvent[] = [];
    agent.subscribe((event) => {
      if (event.type === 'tool_execution_end') throw new Error('PERSISTENCE_UNAVAILABLE');
    });
    agent.subscribe((event) => {
      observed.push(event);
    });
    const running = agent.prompt('read');
    // A detached `expect(promise).rejects` never settles in bun 1.4.4 when the rejection arrives
    // later, so keep the failure as a value and assert once it is available.
    const failure = running.then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    gates[0]!.resolve();
    await vi.waitFor(() =>
      expect(observed.some((event) => event.type === 'tool_execution_end')).toBe(true),
    );
    expect(agent.isRunning()).toBe(true);
    gates[1]!.resolve();
    expect((await failure)?.message).toContain('PERSISTENCE_UNAVAILABLE');
    await agent.waitForIdle();
    expect(agent.isRunning()).toBe(false);
    expect(agent.state.pendingToolCalls.size).toBe(0);
    expect(agent.state.messages.filter((message) => message.role === 'toolResult')).toMatchObject([
      { toolCallId: 'zero', details: { atomicReceipt: { effect: 'unknown' } } },
      { toolCallId: 'one', details: { atomicReceipt: { effect: 'unknown' } } },
    ]);
    expect(observed.at(-1)?.type).toBe('agent_end');
  });

  it('retains the actual tool result when the after-tool hook throws', async () => {
    const receipt = { id: 'write', effect: 'unknown' };
    const agent = fixture(
      [tool(async () => ({ ...result, details: { atomicReceipt: receipt } }))],
      [message('write')],
      {
        afterToolCall: async () => {
          throw new Error('NORMALIZATION_FAILED');
        },
      },
    );
    await agent.prompt('read');
    const stored = agent.state.messages.find((message) => message.role === 'toolResult');
    expect(stored).toMatchObject({
      isError: true,
      details: { atomicReceipt: receipt },
      content: [result.content[0], { text: 'NORMALIZATION_FAILED' }],
    });
  });

  it('emits a paired assistant start/end when a stream has no start event', async () => {
    const reply = fauxAssistantMessage('done');
    const agent = fixture([], [], { streamFn: () => streamed(reply, false) });
    const events: string[] = [];
    agent.subscribe((event) => {
      if ('message' in event && event.message.role === 'assistant') events.push(event.type);
    });
    await agent.prompt('hello');
    expect(events).toEqual(['message_start', 'message_end', 'turn_end']);
  });

  it('refreshes model, tools and system prompt before the next request', async () => {
    const nextModel = { ...model, id: 'next' };
    const contexts: unknown[] = [];
    let request = 0;
    const agent = fixture([tool(async () => result)], [], {
      streamFn: (route, context) => {
        contexts.push({ route, systemPrompt: context.systemPrompt, tools: context.tools });
        return streamed(request++ === 0 ? message('first') : fauxAssistantMessage('done'));
      },
      prepareNextTurnWithContext: (turn) => ({
        model: nextModel,
        thinkingLevel: 'low',
        context: { ...turn.context, systemPrompt: 'new policy', tools: [] },
      }),
    });
    await agent.prompt('read');
    expect(contexts[1]).toMatchObject({ route: nextModel, systemPrompt: 'new policy', tools: [] });
    expect(agent.state.thinkingLevel).toBe('low');
  });

  it('keeps queued follow-up input usable after every tool terminates its batch', async () => {
    const agent = fixture(
      [tool(async () => ({ ...result, terminate: true }))],
      [message('first'), fauxAssistantMessage('follow-up done')],
    );
    agent.followUp({ role: 'user', content: 'next input', timestamp: 2 });
    await agent.prompt('read');
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ text: 'follow-up done' }],
    });
    expect(agent.hasQueuedMessages()).toBe(false);
  });
});

describe('native transcript projection and estimates', () => {
  it('preserves summary/custom/image projections without changing raw records', () => {
    const history: AgentMessage[] = [
      { role: 'compactionSummary', summary: 'checkpoint', tokensBefore: 100, timestamp: 1 },
      { role: 'branchSummary', summary: 'other branch', fromId: 'branch', timestamp: 2 },
      {
        role: 'custom',
        customType: 'notice',
        content: [
          { type: 'text', text: 'text' },
          { type: 'image', data: 'base64', mimeType: 'image/png' },
        ],
        display: false,
        timestamp: 3,
      },
      {
        role: 'bashExecution',
        command: 'pwd',
        output: '/workspace',
        exitCode: 0,
        cancelled: false,
        truncated: true,
        fullOutputPath: '/out.txt',
        timestamp: 4,
      },
      {
        role: 'bashExecution',
        command: 'secret',
        output: '',
        exitCode: 0,
        cancelled: false,
        truncated: false,
        excludeFromContext: true,
        timestamp: 5,
      },
    ];
    const raw = structuredClone(history);
    const projected = convertToLlm(history);
    expect(projected).toHaveLength(4);
    expect(projected[0]?.content).toEqual([
      {
        type: 'text',
        text: 'The conversation history before this point was compacted into the following summary:\n\n<summary>\ncheckpoint\n</summary>',
      },
    ]);
    expect(projected[1]?.content).toEqual([
      {
        type: 'text',
        text: 'The following is a summary of a branch that this conversation came back from:\n\n<summary>\nother branch</summary>',
      },
    ]);
    expect(projected[2]?.content).toEqual(
      history[2] && 'content' in history[2] ? history[2].content : undefined,
    );
    expect(projected[3]?.content).toEqual([
      {
        type: 'text',
        text: 'Ran `pwd`\n```\n/workspace\n```\n\n[Output truncated. Full output: /out.txt]',
      },
    ]);
    expect(history).toEqual(raw);
  });

  it('uses positive provider totals, skips missing zero usage and retains trailing estimates', () => {
    const reply = fauxAssistantMessage('provider reply');
    const observed = {
      ...reply,
      usage: { ...reply.usage, input: 80, output: 20, totalTokens: 90 },
    };
    const absent = fauxAssistantMessage('no usage');
    const tail: AgentMessage = { role: 'user', content: 'tail', timestamp: 3 };
    expect(estimateContextTokens([observed, absent, tail])).toEqual({
      tokens: 90 + estimateTokens(absent) + estimateTokens(tail),
      usageTokens: 90,
      trailingTokens: estimateTokens(absent) + estimateTokens(tail),
      lastUsageIndex: 0,
    });
    expect(
      estimateTokens({
        role: 'user',
        content: [{ type: 'image', data: 'x', mimeType: 'image/png' }],
        timestamp: 4,
      }),
    ).toBe(1200);
  });
});
