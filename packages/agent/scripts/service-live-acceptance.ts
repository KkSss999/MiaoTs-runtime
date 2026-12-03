import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createAgentApplication,
  AgentServiceClient,
  openAgentDatabase,
  type EffectiveModelConfig,
  type ProviderApiFormat,
} from '../src';
import { createInProcessAgentTransport } from '../src/client';
import { loadLocalEnv } from './load-env';
loadLocalEnv();
assert(process.env.DEEPSEEK_API_KEY, 'DEEPSEEK_API_KEY is required.');
const protocols: ProviderApiFormat[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
];
const results: Array<Record<string, unknown>> = [];
for (const api of protocols) {
  const started = Date.now(),
    directory = await mkdtemp(join(tmpdir(), 'miao-service-live-')),
    workspace = join(directory, 'work');
  await mkdir(workspace);
  const opened = openAgentDatabase({
    path: join(directory, 'agent.sqlite'),
    storageKey: randomBytes(32),
  });
  const persistence = opened.persistence;
  const providerId = 'deepseek';
  const catalog: EffectiveModelConfig = {
    providerId,
    modelId: 'deepseek-flash',
    displayName: 'DeepSeek Flash acceptance',
    api,
    contextWindow: 1048576,
    maxOutputTokens: 4096,
    input: ['text', 'image'],
    output: ['text'],
    capabilities: ['chat', 'tools', 'vision'],
    reasoning: true,
    thinking: 'off',
    pricePerMillion: { input: 0, output: 0 },
    enabled: true,
    overridden: false,
  };
  const app = createAgentApplication({
    persistence,
    providers: [
      {
        id: providerId,
        name: 'DeepSeek acceptance',
        baseUrl:
          api === 'anthropic-messages'
            ? 'https://api.deepseek.com/anthropic'
            : 'https://api.deepseek.com',
        apiFormat: api,
        enabled: true,
        apiKey: process.env.DEEPSEEK_API_KEY,
      },
    ],
    runtime: {
      modelCatalog: [catalog],
      env: { MIAO_AGENT_LEGACY_ENV: '0' },
      retry: { maxRetries: 0 },
    },
    fileExec: {
      authorize: async () => true,
      resolveAcquisition: ({ binding }) => ({
        subject: { binding },
        generation: binding.generation!,
        capability: { id: 'acceptance-grant', version: 1, generation: binding.generation },
        policy: {
          root: workspace,
          access: 'read-write',
          operations: ['file_read', 'file_write', 'file_edit', 'exec'],
          network: 'allow',
          timeoutMs: 3000,
        },
      }),
    },
  });
  const client = new AgentServiceClient(createInProcessAgentTransport(app.service));
  try {
    await client.command('service.start', {}, randomUUID());
    const { identity } = await client.command(
      'identity.create',
      { workspaceId: 'live', parentAgentId: null, name: 'Acceptance Agent' },
      randomUUID(),
    );
    const { session } = await client.command(
      'session.create',
      {
        workspaceId: 'live',
        agentId: identity.agentId,
        model: { providerId, modelId: 'deepseek-flash', api, thinkingLevel: 'off' },
      },
      randomUUID(),
    );
    const target = { workspaceId: 'live', agentId: identity.agentId, sessionId: session.sessionId };
    await client.command(
      'input.send',
      {
        target,
        mode: 'queue',
        text: 'Acceptance task: execute exactly these four tools, observing each result before proceeding. 1. file_write path "note.txt", content "alpha\\nbeta\\n", expectedVersion null. 2. file_read path "note.txt" to obtain its exact version. 3. file_edit path "note.txt", replace the unique oldText "beta" with newText "gamma", using that exact expectedVersion. 4. exec command "printf SERVICE_EXEC_OK". Do not use other tools or shell filesystem writes. Finally report only DONE when all four calls returned successfully.',
      },
      randomUUID(),
    );
    let task;
    const until = Date.now() + 90000;
    while (Date.now() < until) {
      const page = await client.query('task.list', { target }, randomUUID());
      task = page.items[0];
      if (task && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert(task, 'Task was not persisted');
    assert.equal(task.status, 'succeeded', task.result ?? task.failure?.message);
    const transcript = await client.query(
      'session.transcript',
      { target, limit: 100 },
      randomUUID(),
    );
    const tools = transcript.messages.filter((message) => message.role === 'toolResult');
    assert.deepEqual(
      tools.map((message) => message.toolName),
      ['file_write', 'file_read', 'file_edit', 'exec'],
    );
    for (const message of tools) {
      assert.equal(message.isError, false);
      assert.equal(message.details.status, 'returned');
      assert.equal(message.details.receipt.valid, true);
    }
    const text = await readFile(join(workspace, 'note.txt'), 'utf8');
    assert.equal(text.replace(/\\n/g, '\n'), 'alpha\ngamma\n');
    const executions = await client.query(
      'execution.list',
      { target: { ...target, taskId: task.taskId, executionId: task.executionId } },
      randomUUID(),
    );
    results.push({
      protocol: api,
      passed: true,
      durationMs: Date.now() - started,
      taskStatus: task.status,
      tools: tools.map((m) => m.toolName),
      executions: executions.length,
    });
    console.log(`PASS full-service ${api}: four native tools, SQLite, exact receipts`);
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    message = message.split(process.env.DEEPSEEK_API_KEY!).join('[REDACTED]');
    results.push({
      protocol: api,
      passed: false,
      error: message,
      durationMs: Date.now() - started,
    });
    console.log(`FAIL full-service ${api}: ${message}`);
  } finally {
    client.dispose();
    await app.close();
    opened.close();
    await rm(directory, { recursive: true, force: true });
  }
}
const out = fileURLToPath(new URL('../../../artifacts/acceptance/', import.meta.url));
await mkdir(out, { recursive: true });
await writeFile(
  join(out, 'service-live.json'),
  JSON.stringify({ at: new Date().toISOString(), results }, null, 2) + '\n',
);
console.log(
  `Full service live acceptance: ${results.filter((r) => r.passed).length}/${results.length} passed`,
);
if (results.some((r) => !r.passed)) process.exitCode = 1;
