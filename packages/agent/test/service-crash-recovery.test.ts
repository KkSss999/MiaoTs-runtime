import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from './vitest-compat';
import { Type } from 'typebox';
import { bindMigrationBackup } from '../src/foundation/storage';
import type { SqliteDatabase } from '../src/foundation/contracts/sqlite';
import { createSqliteAgentPersistence } from '../src/storage/agent-persistence';
import { createAgentApplication } from '../src/server/agent-application';
import { AgentServiceClient } from '../src/client/agent-service-client';
import { createInProcessAgentTransport } from '../src/client/local-transport';

it('recovers the exact input and unknown plugin write after a real process dies mid-dispatch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'miao-crash-recovery-'));
  const databasePath = join(directory, 'agent.sqlite');
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/plugin-crash-child.ts', import.meta.url)),
      databasePath,
    ],
    {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let diagnostics = '';
  child.stderr?.on('data', (chunk) => {
    diagnostics += String(chunk);
  });
  child.stdout?.on('data', (chunk) => {
    diagnostics += String(chunk);
  });
  let database: DatabaseSync | undefined;
  let app: ReturnType<typeof createAgentApplication> | undefined;
  try {
    const evidence = await new Promise<{
      generation: string;
      target: { workspaceId: string; agentId: string; sessionId: string };
      binding: {
        workspaceId: string;
        agentId: string;
        sessionId: string;
        taskId: string;
        executionId: string;
      };
      callId: string;
    }>((resolve, reject) => {
      let ready:
        | {
            generation: string;
            target: { workspaceId: string; agentId: string; sessionId: string };
          }
        | undefined;
      const timer = setTimeout(
        () => reject(new Error(`child did not dispatch: ${diagnostics}`)),
        15000,
      );
      child.on('message', (value) => {
        const message = value as any;
        if (message?.type === 'ready') ready = message;
        if (message?.type === 'dispatched' && ready) {
          clearTimeout(timer);
          resolve({ ...ready, binding: message.binding, callId: message.callId });
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`child exited before dispatch: ${code ?? signal}\n${diagnostics}`));
      });
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    expect(child.kill('SIGKILL')).toBe(true);
    await exited;

    database = new DatabaseSync(databasePath);
    bindMigrationBackup(database as unknown as SqliteDatabase, {
      backup() {
        const backup = join(directory, `backup-${randomUUID()}.sqlite`);
        database!.prepare('VACUUM INTO ?').run(backup);
        return backup;
      },
    });
    const persistence = createSqliteAgentPersistence(
      database as unknown as SqliteDatabase,
      new Uint8Array(32).fill(9),
    );
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    app = createAgentApplication({
      persistence,
      plugins: [
        {
          manifest: {
            protocol: 1,
            id: 'crash-plugin',
            version: '1.0.0',
            tools: [
              {
                name: 'write_item',
                description: 'Write an item',
                parameters: Type.Object({}),
                actionRef: 'write',
                schemaVersion: '2',
                resultSchemaId: 'crash.result',
                resultVersion: 3,
                effect: 'write',
              },
            ],
          },
          bindings: { actions: { write: execute } },
        },
      ],
      runtime: { faux: true, env: {}, includeTestTools: false },
    });
    const status = await app.start();
    const client = new AgentServiceClient(createInProcessAgentTransport(app.service), {
      generation: status.generation,
    });
    const target = {
      ...evidence.target,
      taskId: evidence.binding.taskId,
      executionId: evidence.binding.executionId,
    };
    expect(status.generation).not.toBe(evidence.generation);
    expect(
      await client.query(
        'input.task.get',
        {
          target: evidence.target,
          requestId: 'crash-input',
          originalGeneration: evidence.generation,
        },
        'input-link',
      ),
    ).toMatchObject({ state: 'associated', task: { ...evidence.target, taskId: target.taskId } });
    expect((await client.query('execution.invocations', { target }, 'calls')).items).toMatchObject([
      {
        invocationId: evidence.callId,
        processGeneration: evidence.generation,
        pluginId: 'crash-plugin',
        pluginVersion: '1.0.0',
        resultSchemaId: 'crash.result',
        resultVersion: 3,
        state: 'unknown',
        effect: 'unknown',
        receipt: null,
      },
    ]);
    const task = await client.query(
      'task.get',
      { workspaceId: target.workspaceId, taskId: target.taskId },
      'task',
    );
    expect(task).toMatchObject({ status: 'interrupted' });
    // Recovery continues the Task even though the earlier plugin write stays unknown, and the
    // unknown write is never replayed.
    const resumed = await client.command(
      'task.resume',
      { target: { ...target, expectedRevision: task!.revision } },
      'resume',
    );
    expect(resumed).toMatchObject({ task: { taskId: target.taskId } });
    expect(execute).not.toHaveBeenCalled();
    client.dispose();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (app) await app.close();
    if (database?.isOpen) database.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20000);
