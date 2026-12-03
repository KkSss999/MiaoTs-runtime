import { describe, expect, it, vi } from './vitest-compat';
import { Type } from 'typebox';
import { PluginRuntime } from '../src/plugins/runtime';
import { ToolRegistry } from '../src/tools/tool-registry';
import { HarnessContextRegistry } from '../src/harness/contexts';
import type { EffectReceipt } from '../src/contracts/capabilities';
import type { PluginCallContext, PluginEffectVerification } from '../src/contracts/plugin';

const binding = {
  workspaceId: 'workspace',
  agentId: 'agent',
  sessionId: 'session',
  taskId: 'task',
  executionId: 'execution',
  generation: 'generation',
};
const receipt = (
  context: PluginCallContext,
  effect: EffectReceipt['effect'] = 'committed',
): EffectReceipt => ({
  id: context.callId,
  tool: context.tool!.name,
  schemaId: context.tool!.resultSchemaId,
  resultVersion: context.tool!.resultVersion,
  status: effect === 'not_applied' ? 'failed' : 'returned',
  effect,
  valid: true,
  issues: [],
  dataDigest: 'a'.repeat(64),
  businessOutcome: 'unverified',
});
function setup(
  verifyEffect?: (value: {
    context: PluginCallContext;
    receipt: unknown;
  }) => Promise<PluginEffectVerification | null>,
) {
  const tools = new ToolRegistry();
  const runtime = new PluginRuntime({
    tools,
    contexts: new HarnessContextRegistry<null>(),
    invocation: () => ({ binding, generation: binding.generation }),
    contextInvocation: () => ({ binding, generation: binding.generation }),
    authorize: async () => [],
    verifyEffect,
  });
  const manifest = {
    protocol: 1 as const,
    id: 'plugin',
    version: '2.0.0',
    tools: [
      {
        name: 'write_item',
        description: 'Write item',
        parameters: Type.Object({}),
        actionRef: 'write',
        schemaVersion: '3',
        resultSchemaId: 'plugin.write.result',
        resultVersion: 4,
        effect: 'write' as const,
      },
    ],
  };
  return { tools, runtime, manifest };
}

describe('plugin effect receipt authority', () => {
  it('retains only a Host-verified receipt bound to the exact invocation and result version', async () => {
    const verifier = vi.fn(async ({ receipt: value }: { receipt: unknown }) => ({
      receipt: value as EffectReceipt,
      dispatch: 'dispatched' as const,
    }));
    const { tools, runtime, manifest } = setup(verifier);
    runtime.register(manifest, {
      actions: {
        write: async (_args, context) => ({ content: [], details: { receipt: receipt(context) } }),
      },
    });
    await runtime.activate('plugin');
    const tool = tools.get('write_item')!;
    expect(tool.auditMetadata).toMatchObject({
      pluginId: 'plugin',
      pluginVersion: '2.0.0',
      toolSchemaVersion: '3',
      resultSchemaId: 'plugin.write.result',
      resultVersion: 4,
      effectClass: 'write',
    });
    const result = await tool.execute('call', {});
    const authority = runtime.resultAuthority(() => binding);
    expect(authority.retainResult(result, { toolCallId: 'call', toolName: 'write_item' })).toBe(
      result,
    );
    expect(
      authority.retainResult(structuredClone(result), {
        toolCallId: 'call',
        toolName: 'write_item',
      }),
    ).toBeUndefined();
    expect(
      authority.retainResult(result, { toolCallId: 'other', toolName: 'write_item' }),
    ).toBeUndefined();
    expect(
      runtime
        .resultAuthority(() => ({ ...binding, executionId: 'other' }))
        .retainResult(result, { toolCallId: 'call', toolName: 'write_item' }),
    ).toBeUndefined();
    await runtime.close();
  });

  it('does not trust a plugin assertion, mismatched receipt or a verifier failure', async () => {
    for (const verify of [
      undefined,
      async () => {
        throw new Error('authority unavailable');
      },
      async ({ receipt: value }: { receipt: unknown }) => ({
        receipt: { ...(value as EffectReceipt), id: 'other' },
        dispatch: 'dispatched' as const,
      }),
      async ({ receipt: value }: { receipt: unknown }) => ({
        receipt: { ...(value as EffectReceipt), tool: 'other' },
        dispatch: 'dispatched' as const,
      }),
      async ({ receipt: value }: { receipt: unknown }) => ({
        receipt: { ...(value as EffectReceipt), schemaId: 'other', resultVersion: 5 },
        dispatch: 'dispatched' as const,
      }),
    ]) {
      const { tools, runtime, manifest } = setup(verify);
      runtime.register(manifest, {
        actions: {
          write: async (_args, context) => ({
            content: [],
            details: { receipt: receipt(context) },
          }),
        },
      });
      await runtime.activate('plugin');
      const result = await tools.get('write_item')!.execute('call', {});
      expect(
        runtime
          .resultAuthority(() => binding)
          .retainResult(result, { toolCallId: 'call', toolName: 'write_item' }),
      ).toBeUndefined();
      await runtime.close();
    }
  });

  it('retains not_applied only when the Host verifies an authoritative pre-dispatch refusal', async () => {
    for (const dispatch of ['not_dispatched', 'dispatched'] as const) {
      const { tools, runtime, manifest } = setup(async ({ receipt: value }) => ({
        receipt: value as EffectReceipt,
        dispatch,
      }));
      runtime.register(manifest, {
        actions: {
          write: async (_args, context) => ({
            content: [],
            details: { receipt: receipt(context, 'not_applied') },
          }),
        },
      });
      await runtime.activate('plugin');
      const result = await tools.get('write_item')!.execute('call', {});
      expect(
        Boolean(
          runtime
            .resultAuthority(() => binding)
            .retainResult(result, { toolCallId: 'call', toolName: 'write_item' }),
        ),
      ).toBe(dispatch === 'not_dispatched');
      await runtime.close();
    }
  });

  it('preserves the actual late result without treating an aborted dispatched write as settled', async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
      }),
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    const { tools, runtime, manifest } = setup(async ({ receipt: value }) => ({
      receipt: value as EffectReceipt,
      dispatch: 'dispatched',
    }));
    runtime.register(manifest, {
      actions: {
        write: async (_args, context) => {
          entered();
          await gate;
          return { content: [], details: { receipt: receipt(context) } };
        },
      },
    });
    await runtime.activate('plugin');
    const controller = new AbortController(),
      pending = tools.get('write_item')!.execute('call', {}, controller.signal);
    await started;
    controller.abort();
    release();
    const result = await pending;
    expect((result.details as { receipt: EffectReceipt }).receipt.effect).toBe('committed');
    expect(
      runtime
        .resultAuthority(() => binding)
        .retainResult(result, { toolCallId: 'call', toolName: 'write_item' }),
    ).toBeUndefined();
    await runtime.close();
  });
});
