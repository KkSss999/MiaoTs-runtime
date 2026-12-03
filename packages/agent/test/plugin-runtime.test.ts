import { describe, expect, it, vi } from './vitest-compat';
import { Type } from 'typebox';
import { PluginRuntime } from '../src/plugins/runtime';
import { ToolRegistry } from '../src/tools/tool-registry';
import { HarnessContextRegistry } from '../src/harness/contexts';
import type { PluginManifest } from '../src/contracts/plugin';

const binding = {
  workspaceId: 'workspace',
  agentId: 'agent',
  sessionId: 'session',
  taskId: 'task',
  executionId: 'execution',
  generation: 'process-1',
};
const manifest = (id = 'example', name = 'lookup'): PluginManifest => ({
  protocol: 1,
  id,
  version: '1.0.0',
  tools: [
    {
      name,
      description: 'Read the selected item.',
      parameters: Type.Object({ id: Type.String() }),
      actionRef: 'read',
      schemaVersion: '1',
    },
  ],
});
function setup() {
  const tools = new ToolRegistry(),
    contexts = new HarnessContextRegistry<typeof binding>();
  const authorize = vi.fn(async () => []);
  const runtime = new PluginRuntime({
    tools,
    contexts,
    authorize,
    invocation: () => ({ binding, generation: binding.generation }),
    contextInvocation: (input) => ({ binding: input, generation: input.generation }),
  });
  return { runtime, tools, contexts, authorize };
}

describe('trusted plugin lifecycle', () => {
  it('rejects reserved names and rolls back a conflicting activation', async () => {
    const { runtime, tools } = setup();
    const action = async () => ({ content: [], details: {} });
    expect(() =>
      runtime.register(manifest('reserved', 'file_edit'), { actions: { read: action } }),
    ).toThrow('PLUGIN_TOOL_INVALID');
    runtime.register(manifest('first'), { actions: { read: action } });
    await runtime.activate('first');
    runtime.register(
      {
        ...manifest('second', 'new_tool'),
        tools: [...manifest('second', 'new_tool').tools!, ...manifest().tools!],
      },
      { actions: { read: action } },
    );
    await expect(runtime.activate('second')).rejects.toThrow('TOOL_ALREADY_REGISTERED');
    expect(tools.names()).toEqual(['lookup']);
    await runtime.close();
  });

  it('revokes captured handlers and waits for an already dispatched action', async () => {
    const { runtime, tools } = setup();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    runtime.register(manifest(), {
      actions: {
        read: async (_args, context) => {
          expect(context.binding).toEqual(binding);
          entered();
          await gate;
          expect(context.signal.aborted).toBe(true);
          return {
            content: [{ type: 'text', text: 'Actual completed effect retained.' }],
            details: { status: 'returned' },
          };
        },
      },
    });
    await runtime.activate('example');
    const tool = tools.get('lookup')!;
    const pending = tool.execute('call', { id: 'item' });
    await started;
    let closed = false;
    const closing = runtime.deactivate('example').then(() => {
      closed = true;
    });
    expect(tools.has('lookup')).toBe(false);
    expect(() => tool.execute('late', { id: 'item' })).toThrow('TOOL_REGISTRATION_REVOKED');
    await Promise.resolve();
    expect(closed).toBe(false);
    release();
    expect((await pending).details).toEqual({ status: 'returned' });
    await closing;
    await runtime.close();
  });

  it('requires exact dependency versions and preserves the adopted version', async () => {
    const { runtime } = setup();
    const read = async () => ({ content: [], details: {} });
    const adopted = runtime.register(manifest('base', 'base_read'), { actions: { read } });
    runtime.register(
      { ...manifest('consumer'), dependencies: { base: '1.0.0' } },
      { actions: { read } },
    );
    await expect(runtime.activate('consumer')).rejects.toThrow('PLUGIN_DEPENDENCY_UNAVAILABLE');
    await runtime.activate('base');
    await runtime.activate('consumer');
    await expect(runtime.deactivate('base')).rejects.toThrow('PLUGIN_DEPENDENTS_ACTIVE');
    runtime.assertAdopted(runtime.adopted());
    expect(runtime.adopted()).toContainEqual(adopted);
    expect(() =>
      runtime.register({ ...manifest('base'), version: '2.0.0' }, { actions: { read } }),
    ).toThrow('PLUGIN_ALREADY_REGISTERED');
    await runtime.close();
  });

  it('restores durable pins after a different process registration order', async () => {
    const first = setup(),
      second = setup();
    const bindings = { actions: { read: async () => ({ content: [], details: {} }) } };
    first.runtime.register(manifest('alpha', 'alpha_read'), bindings);
    first.runtime.register(manifest('beta', 'beta_read'), bindings);
    second.runtime.register(manifest('beta', 'beta_read'), bindings);
    second.runtime.register(manifest('alpha', 'alpha_read'), bindings);
    for (const runtime of [first.runtime, second.runtime]) {
      await runtime.activate('alpha');
      await runtime.activate('beta');
    }
    expect(first.runtime.adopted()).not.toEqual(second.runtime.adopted());
    expect(() => second.runtime.assertAdopted(first.runtime.pinnedVersions())).not.toThrow();
    expect(() =>
      second.runtime.assertAdopted([
        { ...first.runtime.pinnedVersions()[0]!, manifestHash: 'changed' },
      ]),
    ).toThrow('PLUGIN_ADOPTION_CHANGED');
    await first.runtime.close();
    await second.runtime.close();
  });
});
