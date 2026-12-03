import { describe, expect, it, vi } from './vitest-compat';
import { Type, validateToolArguments } from '../src/model/native/index';
import { AskRegistry, createAskUserTool } from '../src/tools/ask-user.tool';
import { createNativeTools } from '../src/native-tools';
import { PluginRuntime } from '../src/plugins/runtime';
import { ToolRegistry } from '../src/tools/tool-registry';
import { HarnessContextRegistry } from '../src/harness/contexts';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';

const binding = { workspaceId: 'workspace', sessionId: 'session', agentId: 'agent', storeId: null };

describe('host-owned domain extensions', () => {
  it('omits business schemas from the native tools', () => {
    const tools = createNativeTools({} as never, {
      lease: () => {
        throw new Error('Not executed');
      },
    });
    expect(tools.map((tool) => tool.name)).toEqual([
      'exec',
      'file_read',
      'file_write',
      'file_edit',
    ]);
    expect(JSON.stringify(tools.map((tool) => tool.parameters))).not.toMatch(
      /data:\/\/(commerce|growth|products|reports|operating)/,
    );
  });

  it('offers a host plugin schema and preserves its exact call identity and result', async () => {
    const tools = new ToolRegistry();
    const current = {
      workspaceId: 'workspace',
      agentId: 'agent',
      sessionId: 'session',
      taskId: 'task',
      executionId: 'execution',
      generation: 'process',
    };
    const runtime = new PluginRuntime({
      tools,
      contexts: new HarnessContextRegistry(),
      authorize: async () => [],
      invocation: () => ({ binding: current, generation: current.generation }),
      contextInvocation: () => ({ binding: current, generation: current.generation }),
    });
    const result = {
      content: [{ type: 'text' as const, text: 'owned by the host' }],
      details: { status: 'returned' },
    };
    const action = vi.fn(async () => result);
    runtime.register(
      {
        protocol: 1,
        id: 'custom',
        version: '1',
        tools: [
          {
            name: 'custom_lookup',
            description: 'Host lookup',
            parameters: Type.Object({ id: Type.String() }),
            actionRef: 'lookup',
            schemaVersion: '1',
          },
        ],
      },
      { actions: { lookup: action } },
    );
    try {
      await runtime.activate('custom');
      const read = tools.get('custom_lookup')!;
      const args = { id: 'selected' };
      expect(() =>
        validateToolArguments(read, { id: 'call', name: read.name, arguments: args }),
      ).not.toThrow();
      expect(await read.execute('call', args)).toEqual(result);
      expect(action).toHaveBeenCalledWith(
        args,
        expect.objectContaining({ binding: current, generation: 'process', callId: 'call' }),
      );
    } finally {
      await runtime.close();
    }
  });

  it('rechecks an injected answer constraint after restart without accepting a rejected answer', async () => {
    const store = new InMemoryHarnessStore();
    const context = () => ({ binding, taskId: 'task', executionId: 'execution' });
    const first = new AskRegistry({ store, context });
    const pending = first.wait({
      id: 'ask',
      sessionId: 'session',
      question: 'Approve?',
      options: ['Approve', 'Reject'],
      askedAt: 1,
    });
    await vi.waitFor(() => expect(first.list()).toHaveLength(1));
    const validateAnswer = vi.fn((_ask, answer: string) => {
      if (answer !== 'Approve') throw new Error('Host requires the approved option');
    });
    const recovered = new AskRegistry({ store, context, validateAnswer });
    await expect(recovered.answer('session', 'ask', 'custom answer')).rejects.toThrow(
      'Host requires',
    );
    expect(store.get('owner_request', 'ask')).toMatchObject({ status: 'pending', answer: null });
    await expect(recovered.answer('session', 'ask', 'Approve')).resolves.toMatchObject({
      status: 'answered',
      answer: 'Approve',
    });
    expect(validateAnswer).toHaveBeenCalledTimes(2);
    void pending.catch(() => undefined);
    await first.suspend();
  });

  it('releases prepared domain state on cancellation after publishing the durable question', async () => {
    const registry = new AskRegistry(),
      release = vi.fn(async () => {});
    const tool = createAskUserTool({
      sessionId: 'session',
      registry,
      now: Date.now,
      domain: {
        parameters: { domainChoice: Type.Optional(Type.String()) },
        prepare: async () => ({ release }),
      },
    });
    expect(() =>
      validateToolArguments(tool, {
        id: 'ask',
        name: tool.name,
        arguments: { question: 'Continue?', options: ['Yes'] },
      }),
    ).not.toThrow();
    const abort = new AbortController();
    const pending = tool.execute(
      'ask',
      { question: 'Continue?', options: ['Yes'], domainChoice: 'host-specific' },
      abort.signal,
    );
    await vi.waitFor(() => expect(registry.has('ask')).toBe(true));
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(release).toHaveBeenCalledOnce();
  });
});
