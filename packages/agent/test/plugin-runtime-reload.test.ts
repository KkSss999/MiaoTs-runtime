import { describe, expect, it } from './vitest-compat';
import { Type } from 'typebox';
import { PluginRuntime } from '../src/plugins/runtime';
import { ToolRegistry } from '../src/tools/tool-registry';
import { HarnessContextRegistry } from '../src/harness/contexts';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import type { PluginBindings, PluginManifest } from '../src/contracts/plugin';

const binding = {
  workspaceId: 'workspace',
  agentId: 'agent',
  sessionId: 'session',
  generation: 'process',
};
function plugin(
  version: string,
  options: { block?: Promise<void>; started?: () => void; activate?: () => Promise<void> } = {},
) {
  const manifest: PluginManifest = {
    protocol: 1,
    id: 'example',
    version,
    tools: [
      {
        name: 'lookup',
        description: 'Look up',
        parameters: Type.Object({}),
        actionRef: 'lookup',
        schemaVersion: '1',
      },
    ],
  };
  const bindings: PluginBindings = {
    actions: {
      lookup: async () => {
        options.started?.();
        await options.block;
        return { content: [{ type: 'text', text: version }], details: { version } };
      },
    },
    activate: async () => options.activate?.(),
  };
  return { manifest, bindings };
}
function runtime() {
  const tools = new ToolRegistry();
  const pluginRuntime = new PluginRuntime({
    tools,
    contexts: new HarnessContextRegistry<typeof binding>(),
    invocation: () => ({ binding, generation: binding.generation }),
    contextInvocation: (input) => ({ binding: input, generation: input.generation }),
    authorize: async () => [],
  });
  return { tools, pluginRuntime };
}

describe('plugin explicit replacement', () => {
  it('requires a version bump, drains old calls, then activates the new implementation', async () => {
    const { tools, pluginRuntime } = runtime();
    let release!: () => void, signalStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const old = plugin('1.0.0', { block: gate, started: signalStarted });
    pluginRuntime.register(old.manifest, old.bindings);
    await pluginRuntime.activate('example');
    await expect(
      pluginRuntime.replace(plugin('1.0.0').manifest, plugin('1.0.0').bindings),
    ).rejects.toThrow('PLUGIN_REPLACEMENT_REQUIRES_VERSION_BUMP');
    const call = tools.get('lookup')!.execute('call', {});
    await started;
    let replaced = false;
    const reload = pluginRuntime
      .replace(plugin('2.0.0').manifest, plugin('2.0.0').bindings)
      .then((result) => {
        replaced = true;
        return result;
      });
    await Promise.resolve();
    expect(replaced).toBe(false);
    release();
    expect((await call).details).toEqual({ version: '1.0.0' });
    expect((await reload).adoption).toMatchObject({ id: 'example', version: '2.0.0' });
    expect((await tools.get('lookup')!.execute('next', {})).details).toEqual({ version: '2.0.0' });
    await pluginRuntime.close();
  });

  it('restores the prior plugin when replacement activation fails', async () => {
    const { tools, pluginRuntime } = runtime();
    const old = plugin('1.0.0');
    pluginRuntime.register(old.manifest, old.bindings);
    await pluginRuntime.activate('example');
    const capturedBeforeReload = tools.get('lookup')!;
    const broken = plugin('2.0.0', {
      activate: async () => {
        throw new Error('cannot start');
      },
    });
    await expect(pluginRuntime.replace(broken.manifest, broken.bindings)).rejects.toThrow(
      'cannot start',
    );
    expect(pluginRuntime.snapshots()).toEqual([
      expect.objectContaining({ id: 'example', version: '1.0.0', state: 'active' }),
    ]);
    expect(() => capturedBeforeReload.execute('stale', {})).toThrow('TOOL_REGISTRATION_REVOKED');
    expect((await tools.get('lookup')!.execute('call', {})).details).toEqual({ version: '1.0.0' });
    await pluginRuntime.close();
  });

  it('refuses replacement while a durable Task can still resume with the pinned version', async () => {
    const agentRuntime = new AgentRuntime({ faux: true, env: {} });
    try {
      const old = plugin('1.0.0');
      agentRuntime.plugins.register(old.manifest, old.bindings);
      await agentRuntime.plugins.activate('example');
      const task = agentRuntime.harness.prepare(
        { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session', storeId: null },
        { id: 'task', title: 'Pinned work', origin: 'owner' },
      );
      agentRuntime.harness.checkpoint(task.id, { plugins: agentRuntime.plugins.pinnedVersions() });
      const next = plugin('2.0.0');
      await expect(agentRuntime.reloadPlugin(next.manifest, next.bindings)).rejects.toThrow(
        'PLUGIN_REPLACEMENT_BLOCKED_BY_TASK_PIN',
      );
      expect(agentRuntime.plugins.snapshots()).toEqual([
        expect.objectContaining({ id: 'example', version: '1.0.0', state: 'active' }),
      ]);
    } finally {
      await agentRuntime.dispose();
    }
  });
});
