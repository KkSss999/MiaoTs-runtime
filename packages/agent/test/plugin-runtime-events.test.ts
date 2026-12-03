import { describe, expect, it, vi } from './vitest-compat';
import { PluginRuntime } from '../src/plugins/runtime';
import { ToolRegistry } from '../src/tools/tool-registry';
import { HarnessContextRegistry } from '../src/harness/contexts';
import type { PluginBindings, PluginManifest } from '../src/contracts/plugin';
import type { BeforeToolCallContext } from '../src/core/protocol';

const binding = {
  workspaceId: 'workspace',
  agentId: 'agent',
  sessionId: 'session',
  generation: 'process-1',
};
function setup() {
  const authorize = vi.fn(async () => []);
  const invocation = vi.fn(() => ({ binding, generation: binding.generation }));
  const onEventError = vi.fn();
  return {
    authorize,
    invocation,
    runtime: new PluginRuntime({
      tools: new ToolRegistry(),
      contexts: new HarnessContextRegistry<null>(),
      authorize,
      invocation,
      contextInvocation: () => ({ binding, generation: binding.generation }),
      onEventError,
    }),
    onEventError,
  };
}
function manifest(
  id: string,
  event: 'agent_start' | 'before_tool_call',
  order = 0,
): PluginManifest {
  return {
    protocol: 1,
    id,
    version: '1',
    events: [{ id: 'listener', event, actionRef: 'listen', order }],
  };
}
const before = {
  toolCall: { id: 'call', name: 'read', type: 'toolCall', arguments: {} },
  args: {},
  context: { systemPrompt: '', messages: [] },
  assistantMessage: { role: 'assistant' },
} as unknown as BeforeToolCallContext;

describe('plugin lifecycle events', () => {
  it('orders authorized listeners and isolates observation failures', async () => {
    const { runtime, authorize, invocation, onEventError } = setup();
    const calls: string[] = [];
    for (const [id, order] of [
      ['first', 5],
      ['second', -1],
      ['third', 5],
    ] as const) {
      runtime.register(manifest(id, 'agent_start', order), {
        actions: {},
        events: {
          listen: async (event, context) => {
            expect(event.type).toBe('agent_start');
            expect(context.binding).toEqual(binding);
            calls.push(id);
            if (id === 'first') throw new Error('observer failed');
          },
        },
      });
      await runtime.activate(id);
    }
    const result = await runtime.dispatch({ type: 'agent_start' }, 'run');
    expect(calls).toEqual(['second', 'first', 'third']);
    expect(result.errors).toEqual([
      { pluginId: 'first', listenerId: 'listener', message: 'observer failed' },
    ]);
    expect(onEventError).toHaveBeenCalledWith(result.errors[0]);
    expect(authorize).toHaveBeenCalledTimes(3);
    expect(invocation).toHaveBeenCalledWith('run');
    await runtime.close();
  });

  it('only blocks explicit decisions and fails closed on gate errors', async () => {
    const { runtime } = setup();
    let response: Awaited<ReturnType<NonNullable<PluginBindings['events']>[string]>>;
    let failed = false;
    runtime.register(manifest('gate', 'before_tool_call'), {
      actions: {},
      events: {
        listen: async () => {
          if (failed) throw new Error('security unavailable');
          return response;
        },
      },
    });
    await runtime.activate('gate');
    response = { reason: 'information', terminate: true };
    expect(await runtime.beforeToolCall(before)).toBeUndefined();
    response = { block: false };
    expect(await runtime.beforeToolCall(before)).toBeUndefined();
    response = { block: true, reason: 'denied' };
    expect(await runtime.beforeToolCall(before)).toMatchObject({ block: true, reason: 'denied' });
    failed = true;
    expect(await runtime.beforeToolCall(before)).toMatchObject({ block: true });
    await runtime.close();
  });

  it('revokes listeners, cancels active calls and drains them on unload', async () => {
    const { runtime } = setup();
    let enter!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const listen = vi.fn(async (_event, context) => {
      enter();
      await pending;
      expect(context.signal.aborted).toBe(true);
    });
    runtime.register(manifest('observer', 'agent_start'), { actions: {}, events: { listen } });
    await runtime.activate('observer');
    const dispatch = runtime.dispatch({ type: 'agent_start' }, 'run');
    await started;
    let drained = false;
    const unload = runtime.deactivate('observer').then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    await runtime.dispatch({ type: 'agent_start' }, 'late');
    expect(listen).toHaveBeenCalledTimes(1);
    release();
    await dispatch;
    await unload;
    expect(drained).toBe(true);
    await runtime.close();
  });

  it('contains authorization errors for observations and rejects gates', async () => {
    const { runtime, authorize } = setup();
    const listen = vi.fn(async () => undefined);
    runtime.register(
      {
        protocol: 1,
        id: 'both',
        version: '1',
        events: [
          { id: 'observe', event: 'agent_start', actionRef: 'listen' },
          { id: 'gate', event: 'before_tool_call', actionRef: 'listen' },
        ],
      },
      { actions: {}, events: { listen } },
    );
    await runtime.activate('both');
    authorize.mockRejectedValue(new Error('unauthorized'));
    expect((await runtime.dispatch({ type: 'agent_start' }, 'run')).errors).toHaveLength(1);
    expect(await runtime.beforeToolCall(before)).toMatchObject({ block: true });
    expect(listen).not.toHaveBeenCalled();
    await runtime.close();
  });
});
