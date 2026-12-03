import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from './vitest-compat';
import { createAgentApplication, openAgentDatabase } from '../src/server';
import { AgentServiceClient, createInProcessAgentTransport } from '../src/client';
import type { EffectiveModelConfig } from '../src/foundation/contracts/models/types';

it.each([false, true])(
  'continues plain-text work after enabling model capabilities (prior image rejection: %s)',
  async (rejectImage) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'miao-capability-recovery-'));
    const database = openAgentDatabase({
      path: path.join(directory, 'agent.db'),
      storageKey: new Uint8Array(32).fill(9),
    });
    const provider = {
      id: 'fixture',
      name: 'Fixture',
      baseUrl: 'https://fixture.invalid/v1',
      apiFormat: 'openai-responses' as const,
      enabled: true,
      apiKey: 'fixture',
    };
    const model: EffectiveModelConfig = {
      providerId: 'fixture',
      modelId: 'one',
      displayName: 'One',
      api: 'openai-responses',
      contextWindow: 10000,
      maxOutputTokens: 500,
      input: ['text'],
      output: ['text'],
      capabilities: ['chat', 'tools'],
      reasoning: false,
      thinking: 'off',
      pricePerMillion: { input: 0, output: 0 },
      enabled: true,
      overridden: false,
    };
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: 'response',
            model: 'one',
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'Done.' }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const app = createAgentApplication({
      persistence: database.persistence,
      providers: [provider],
      runtime: {
        env: { MIAO_AGENT_LEGACY_ENV: '0' },
        modelCatalog: [model],
        defaultModel: { providerId: 'fixture', modelId: 'one' },
        fetch,
      },
    });
    let client: AgentServiceClient | undefined;
    try {
      await app.start();
      const ready = await app.ready();
      client = new AgentServiceClient(
        createInProcessAgentTransport(
          app.bindAuthenticatedCaller({ kind: 'host', hostId: 'fixture', label: 'Fixture' }),
        ),
        { generation: ready.generation },
      );
      const { identity } = await client.command(
        'identity.create',
        { workspaceId: 'ws', parentAgentId: null, name: 'Fixture' },
        'identity',
      );
      const { session } = await client.command(
        'session.create',
        {
          workspaceId: 'ws',
          agentId: identity.agentId,
          model: { providerId: 'fixture', modelId: 'one' },
        },
        'session',
      );
      const target = { workspaceId: 'ws', agentId: identity.agentId, sessionId: session.sessionId };
      if (rejectImage) {
        await expect(
          client.command(
            'input.send',
            {
              target,
              mode: 'queue',
              text: 'Image',
              images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
            },
            'rejected',
          ),
        ).rejects.toMatchObject({ code: 'MODEL_IMAGE_UNSUPPORTED' });
        expect(fetch).not.toHaveBeenCalled();
        expect(
          await client.query('input.task.get', {
            target,
            requestId: 'rejected',
            originalGeneration: ready.generation,
          }),
        ).toMatchObject({ state: 'not_applied', inputId: null });
      } else {
        await client.command(
          'input.send',
          { target, mode: 'queue', text: 'Before settings' },
          'before',
        );
        await vi.waitFor(async () =>
          expect((await client!.query('task.list', { target })).items[0]?.status).toBe('succeeded'),
        );
      }
      app.updateModelCatalog(
        [provider],
        [
          {
            ...model,
            input: ['text', 'image'],
            capabilities: ['chat', 'tools', 'vision', 'reasoning'],
            reasoning: true,
          },
        ],
      );
      await client.command(
        'input.send',
        { target, mode: 'queue', text: 'After settings, plain text' },
        'after',
      );
      await vi.waitFor(async () => {
        const tasks = (await client!.query('task.list', { target })).items;
        expect(tasks.length).toBe(rejectImage ? 1 : 2);
        expect(tasks.every((task) => task.status === 'succeeded')).toBe(true);
      });
    } finally {
      client?.dispose();
      await app.close();
      database.close();
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
