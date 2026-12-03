import { describe, expect, it, vi } from './vitest-compat';
import { Type } from 'typebox';
import {
  createExtension,
  type ExtensionAPI,
  type ExtensionToolDefinition,
} from '../src/plugins/extension-api';
import { PluginRuntime } from '../src/plugins/runtime';
import { ToolRegistry } from '../src/tools/tool-registry';
import { HarnessContextRegistry } from '../src/harness/contexts';
import type { PluginCallContext } from '../src/contracts/plugin';

const binding = {
  workspaceId: 'workspace',
  agentId: 'agent',
  sessionId: 'session',
  generation: 'process',
};
const call: PluginCallContext = {
  plugin: { id: 'example', version: '1' },
  binding,
  generation: 'process',
  callId: 'call',
  capabilities: [],
  signal: new AbortController().signal,
};
const tool = (): ExtensionToolDefinition => ({
  name: 'lookup',
  description: 'Look up an item',
  parameters: Type.Object({ id: Type.String() }),
  resultSchema: Type.Object({ found: Type.Boolean() }),
  execute: async () => ({ content: [{ type: 'text', text: 'found' }], details: { found: true } }),
});

describe('extension registration adapter', () => {
  it('compiles tools and context into the existing runtime and closes captured registration', async () => {
    let captured!: ExtensionAPI;
    const source = tool();
    const compiled = await createExtension({ id: 'example', version: '1' }, async (api) => {
      captured = api;
      await Promise.resolve();
      api.registerTool(source);
      api.registerContext({ id: 'notes', order: 2, read: async () => [] });
    });
    source.description = 'changed';
    expect(compiled.manifest.tools?.[0]).toMatchObject({
      actionRef: 'lookup',
      schemaVersion: '1',
      description: 'Look up an item',
    });
    expect(JSON.parse(JSON.stringify(compiled.manifest))).toEqual(compiled.manifest);
    expect(() => captured.registerTool(tool())).toThrow('EXTENSION_REGISTRATION_CLOSED');
    const tools = new ToolRegistry(),
      contexts = new HarnessContextRegistry<typeof binding>();
    const runtime = new PluginRuntime({
      tools,
      contexts,
      authorize: async () => [],
      invocation: () => ({ binding, generation: binding.generation }),
      contextInvocation: (input) => ({ binding: input, generation: input.generation }),
    });
    runtime.register(compiled.manifest, compiled.bindings);
    await runtime.activate('example');
    expect((await tools.get('lookup')!.execute('call', { id: 'one' })).details).toEqual({
      found: true,
    });
    expect(runtime.contextIds()).toEqual(['plugin:example:notes']);
    await runtime.close();
  });

  it('rejects duplicate names and binding references without replacing the first handler', async () => {
    await createExtension({ id: 'example', version: '1' }, (api) => {
      api.registerTool(tool());
      expect(() => api.registerTool(tool())).toThrow('EXTENSION_TOOL_DUPLICATE');
      expect(() => api.registerTool({ ...tool(), name: 'other', actionRef: 'lookup' })).toThrow(
        'EXTENSION_TOOL_DUPLICATE',
      );
      api.registerContext({ id: 'notes', read: async () => [] });
      expect(() => api.registerContext({ id: 'notes', read: async () => [] })).toThrow(
        'EXTENSION_CONTEXT_DUPLICATE',
      );
      expect(() =>
        api.registerContext({ id: 'other', actionRef: 'notes', read: async () => [] }),
      ).toThrow('EXTENSION_CONTEXT_DUPLICATE');
    });
  });

  it('rejects blank action refs, invalid schemas and native names at registration', async () => {
    await createExtension({ id: 'example', version: '1' }, (api) => {
      for (const actionRef of ['', ' ', 'bad/ref']) {
        expect(() => api.registerTool({ ...tool(), actionRef })).toThrow(
          'EXTENSION_ACTION_REF_INVALID',
        );
        expect(() => api.registerContext({ id: 'notes', actionRef, read: async () => [] })).toThrow(
          'EXTENSION_ACTION_REF_INVALID',
        );
      }
      expect(() => api.registerTool({ ...tool(), parameters: null as never })).toThrow(
        'EXTENSION_TOOL_INVALID',
      );
      expect(() => api.registerTool({ ...tool(), resultSchema: 'invalid' as never })).toThrow(
        'EXTENSION_TOOL_INVALID',
      );
      for (const name of ['exec', 'file_read', 'file_write', 'file_edit'])
        expect(() => api.registerTool({ ...tool(), name })).toThrow('EXTENSION_TOOL_INVALID');
    });
  });

  it('checks arguments before dispatch and validates returned details', async () => {
    const execute = vi.fn(tool().execute);
    const compiled = await createExtension({ id: 'example', version: '1' }, (api) =>
      api.registerTool({ ...tool(), execute }),
    );
    await expect(compiled.bindings.actions.lookup!({ id: 1 }, call)).rejects.toThrow(
      'PLUGIN_ARGUMENTS_INVALID',
    );
    expect(execute).not.toHaveBeenCalled();
    const invalid = await createExtension({ id: 'invalid', version: '1' }, (api) =>
      api.registerTool({
        ...tool(),
        execute: async () => ({ content: [], details: { found: 'wrong' } }),
      }),
    );
    await expect(invalid.bindings.actions.lookup!({ id: 'one' }, call)).rejects.toThrow(
      'PLUGIN_RESULT_INVALID',
    );
  });

  it('preserves handler errors and actual results after cancellation', async () => {
    const error = new Error('unknown effect');
    const compiled = await createExtension({ id: 'example', version: '1' }, (api) =>
      api.registerTool({
        ...tool(),
        execute: async () => {
          throw error;
        },
      }),
    );
    await expect(compiled.bindings.actions.lookup!({ id: 'one' }, call)).rejects.toBe(error);
    const controller = new AbortController();
    controller.abort();
    const result = { content: [], details: { found: true, receipt: { effect: 'unknown' } } };
    const completed = await createExtension({ id: 'completed', version: '1' }, (api) =>
      api.registerTool({ ...tool(), execute: async () => result }),
    );
    expect(
      await completed.bindings.actions.lookup!(
        { id: 'one' },
        { ...call, signal: controller.signal },
      ),
    ).toBe(result);
  });

  it('closes registration when extension setup fails', async () => {
    let captured!: ExtensionAPI;
    await expect(
      createExtension({ id: 'example', version: '1' }, (api) => {
        captured = api;
        throw new Error('setup');
      }),
    ).rejects.toThrow('setup');
    expect(() => captured.registerTool(tool())).toThrow('EXTENSION_REGISTRATION_CLOSED');
  });
  it('compiles stable event registrations and rejects invalid or duplicate listeners', async () => {
    const compiled = await createExtension({ id: 'example', version: '1' }, (api) => {
      api.on('agent_start', async () => {});
      api.on('turn_start', async () => {}, { id: 'turn', order: -2 });
      expect(() => api.on('agent_end', async () => {}, { id: 'turn' })).toThrow(
        'EXTENSION_EVENT_DUPLICATE',
      );
      expect(() => api.on('invalid' as never, async () => {})).toThrow('EXTENSION_EVENT_INVALID');
      expect(() => api.on('agent_end', async () => {}, { id: '' })).toThrow(
        'EXTENSION_EVENT_INVALID',
      );
      expect(() => api.on('agent_end', async () => {}, { order: NaN })).toThrow(
        'EXTENSION_EVENT_INVALID',
      );
    });
    expect(compiled.manifest.events).toEqual([
      { id: 'event-1', event: 'agent_start', actionRef: 'event-1' },
      { id: 'turn', event: 'turn_start', actionRef: 'turn', order: -2 },
    ]);
    expect(
      await compiled.bindings.events!['event-1']!({ type: 'agent_start' }, call),
    ).toBeUndefined();
  });

  it('gives only explicit before-tool blocking semantic meaning', async () => {
    const compiled = await createExtension({ id: 'example', version: '1' }, (api) => {
      api.on('agent_start', async () => ({ block: true, terminate: true }));
      api.on('before_tool_call', async () => ({ block: false, terminate: true }));
      api.on('before_tool_call', async () => ({ block: true, reason: 'denied', terminate: true }));
      api.on('before_tool_call', async () => ({ block: 'yes' as never }));
    });
    const event = { type: 'before_tool_call', value: {} } as never;
    expect(
      await compiled.bindings.events!['event-1']!({ type: 'agent_start' }, call),
    ).toBeUndefined();
    expect(await compiled.bindings.events!['event-2']!(event, call)).toBeUndefined();
    expect(await compiled.bindings.events!['event-3']!(event, call)).toEqual({
      block: true,
      reason: 'denied',
      terminate: true,
    });
    expect(await compiled.bindings.events!['event-4']!(event, call)).toBeUndefined();
  });

  it('runs the registrations whose inferred types extension-api.types.ts asserts', async () => {
    const compiled = await createExtension({ id: 'typed', version: '1' }, (api) => {
      api.registerTool({
        name: 'weather',
        description: 'Weather',
        parameters: Type.Object({ city: Type.String() }),
        execute: async ({ city }) => {
          return { content: [{ type: 'text', text: city.toUpperCase() }], details: {} };
        },
      });
      api.on('tool_execution_end', async () => {});
      api.on('before_tool_call', async () => {});
      api.on('message_start', async (event) => {
        expect(event.message).toBeDefined();
      });
    });
    expect((await compiled.bindings.actions.weather!({ city: 'Tokyo' }, call)).content).toEqual([
      { type: 'text', text: 'TOKYO' },
    ]);
  });
});
