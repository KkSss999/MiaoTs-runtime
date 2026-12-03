import { describe, expect, it } from './vitest-compat';
import {
  Agent,
  bindPreparedAgentRequest,
  captureAuthorizedTool,
  captureToolAuthorizations,
  toolDescriptor,
  type AgentTool,
  type AgentToolResult,
} from '../src/core';
import { ContextService } from '../src/context/context-service';
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  Type,
  type Model,
} from '../src/model/native';

const model: Model = {
  id: 'handler-model',
  name: 'Handler model',
  provider: 'fixture',
  api: 'fixture',
  baseUrl: '',
  reasoning: false,
  input: ['text'],
  contextWindow: 8192,
  maxTokens: 512,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
class HostTool implements AgentTool {
  #identity = 'original-receiver';
  #calls = 0;
  name = 'read';
  label = 'Read';
  description = 'Read';
  parameters = Type.Object({ id: Type.String() });
  executionMode: AgentTool['executionMode'] = 'parallel';
  replay: AgentTool['replay'] = 'safe';
  enabled = true;
  get calls() {
    return this.#calls;
  }
  prepareArguments(value: unknown) {
    expect(this.#identity).toBe('original-receiver');
    return value as { id: string };
  }
  executionResource(_value: unknown) {
    return this.#identity;
  }
  async execute(_callId: string, params: { id: string }): Promise<AgentToolResult> {
    if (!this.enabled) throw new Error('HOST_CAPABILITY_REVOKED');
    this.#calls++;
    return { content: [{ type: 'text', text: `${this.#identity}:${params.id}` }], details: {} };
  }
}
function selected(tool: AgentTool) {
  return { context: { messages: [], tools: [toolDescriptor(tool)] }, tools: [tool] };
}

describe('prepared handler authority identity', () => {
  it('proves a Core-created capture and rebinds it to the original authorized receiver', async () => {
    const original = new HostTool();
    const authorization = captureToolAuthorizations([original]);
    const captured = captureAuthorizedTool(original);
    expect(captured.execute).not.toBe(original.execute);
    expect(captured.prepareArguments).not.toBe(original.prepareArguments);
    expect(captured.executionResource).not.toBe(original.executionResource);
    expect(captured.prepareArguments!({ id: 'one' })).toEqual({ id: 'one' });
    expect(captured.executionResource!({ id: 'one' })).toBe('original-receiver');
    const prepared = bindPreparedAgentRequest(selected(captured), authorization);
    expect(prepared.tools[0]).toBe(original);
    await expect(prepared.tools[0]!.execute('call', { id: 'one' })).resolves.toMatchObject({
      content: [{ text: 'original-receiver:one' }],
    });
    expect(original.calls).toBe(1);
    expect(Object.isFrozen(original)).toBe(false);
    expect(Object.isFrozen(original.parameters)).toBe(false);
    original.enabled = false;
    await expect(captured.execute('revoked', { id: 'two' })).rejects.toThrow(
      'HOST_CAPABILITY_REVOKED',
    );
    expect(original.calls).toBe(1);
  });

  it('does not accept a hand-written wrapper, copied proof functions or another receiver with the same prototype methods', () => {
    const original = new HostTool(),
      other = new HostTool();
    const authorized = captureToolAuthorizations([original]);
    expect(other.execute).toBe(original.execute);
    expect(() => bindPreparedAgentRequest(selected(other), authorized)).toThrow(
      'CONTEXT_PREPARATION_TOOL_UNAUTHORIZED',
    );
    expect(() =>
      bindPreparedAgentRequest(selected(captureAuthorizedTool(other)), authorized),
    ).toThrow('CONTEXT_PREPARATION_TOOL_UNAUTHORIZED');
    const handmade: AgentTool = {
      ...original,
      execute: (id, args, _signal, _update) => original.execute(id, args as { id: string }),
    };
    expect(() => bindPreparedAgentRequest(selected(handmade), authorized)).toThrow(
      'CONTEXT_PREPARATION_TOOL_UNAUTHORIZED',
    );
    const captured = captureAuthorizedTool(original),
      copy: AgentTool = { ...captured };
    expect(() => bindPreparedAgentRequest(selected(copy), authorized)).toThrow(
      'CONTEXT_PREPARATION_TOOL_UNAUTHORIZED',
    );
  });

  it.each([
    'execute',
    'prepareArguments',
    'executionResource',
    'executionMode',
    'replay',
    'schema',
  ] as const)('rejects captures after the original authority changes its %s', async (changed) => {
    const original: AgentTool = new HostTool();
    const authorized = captureToolAuthorizations([original]),
      captured = captureAuthorizedTool(original);
    if (changed === 'execute') original.execute = async () => ({ content: [], details: {} });
    if (changed === 'prepareArguments') original.prepareArguments = (value) => value;
    if (changed === 'executionResource') original.executionResource = () => 'other-resource';
    if (changed === 'executionMode') original.executionMode = 'sequential';
    if (changed === 'replay') original.replay = 'never';
    if (changed === 'schema') original.parameters = Type.Object({ changed: Type.String() });
    expect(() => bindPreparedAgentRequest(selected(captured), authorized)).toThrow(
      'CONTEXT_PREPARATION_TOOL_UNAUTHORIZED',
    );
    await expect(captured.execute('stale', { id: 'one' })).rejects.toThrow(
      'CONTEXT_PREPARATION_TOOL_REVOKED',
    );
  });

  it('connects a nonempty ContextService tool inventory to the real Core without changing its handler identity', async () => {
    const original = new HostTool(),
      service = new ContextService();
    let requests = 0;
    const agent = new Agent({
      initialState: { model, tools: [original] },
      prepareRequest: (input, signal) =>
        service.prepare({
          binding: { workspaceId: 'workspace', agentId: null, sessionId: 'session' },
          model: input.model,
          transcript: input.messages,
          tools: input.tools,
          thinkingLevel: input.thinkingLevel,
          systemPrompt: input.systemPrompt,
          signal,
        }),
      streamFn: () => {
        const message =
          requests++ === 0
            ? fauxAssistantMessage(fauxToolCall('read', { id: 'one' }, { id: 'call' }), {
                stopReason: 'toolUse',
              })
            : fauxAssistantMessage('finished');
        const output = createAssistantMessageEventStream();
        output.push({
          type: 'done',
          reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
          message,
        });
        return output;
      },
    });
    await agent.prompt('read');
    expect(original.calls).toBe(1);
    expect(requests).toBe(2);
    expect(agent.state.messages.find((message) => message.role === 'toolResult')).toMatchObject({
      toolCallId: 'call',
      isError: false,
      content: [{ text: 'original-receiver:one' }],
    });
    expect(Object.isFrozen(original)).toBe(false);
  });
});
