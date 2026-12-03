import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from './vitest-compat';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { AgentService } from '../src/server/agent-service';
import { AgentServiceClient } from '../src/client/agent-service-client';
import { createInProcessAgentTransport } from '../src/client/local-transport';
import { createSqliteAgentPersistence } from '../src/storage/agent-persistence';
import { bindMigrationBackup } from '../src/foundation/storage';
import type { SqliteDatabase } from '../src/foundation/contracts/sqlite';

it.each(['resource-only', 'correlated', 'unlinked', 'unreported', 'pending'] as const)(
  'reports resource uncertainty through the Service and Client: %s',
  async (scenario) => {
    const dir = await mkdtemp(join(tmpdir(), 'miao-stop-receipt-'));
    const db = new DatabaseSync(join(dir, 'agent.db'));
    bindMigrationBackup(db as unknown as SqliteDatabase, {
      backup() {
        db.prepare('VACUUM INTO ?').run(join(dir, `backup-${randomUUID()}.db`));
      },
    });
    const persistence = createSqliteAgentPersistence(
      db as unknown as SqliteDatabase,
      new Uint8Array(32).fill(7),
    );
    const runtime = new AgentRuntime({
      faux: true,
      env: {},
      store: persistence.sessions,
      agentRegistry: persistence.identities,
      runReports: persistence.reports,
      harnessStore: persistence.harness,
    });
    const report =
      scenario === 'unreported'
        ? undefined
        : scenario === 'pending'
          ? {
              leaseId: 'lease',
              state: 'revoked',
              pendingOperationIds: ['operation'],
              unknownOperationIds: [],
              released: false,
            }
          : {
              leaseId: 'lease',
              state: 'released',
              pendingOperationIds: [],
              unknownOperationIds: ['operation'],
              released: true,
            };
    runtime.attachExecutionResources({
      revoke() {},
      drain: async () => report,
      release: async () => report,
    });
    const service = new AgentService({ runtime, requests: persistence.requests });
    const client = new AgentServiceClient(createInProcessAgentTransport(service));
    try {
      await client.start('start');
      const { identity } = await client.command(
        'identity.create',
        { workspaceId: 'ws', parentAgentId: null, name: 'Agent' },
        'identity',
      );
      const { session } = await client.command(
        'session.create',
        { workspaceId: 'ws', agentId: identity.agentId },
        'session',
      );
      const target = { workspaceId: 'ws', agentId: identity.agentId, sessionId: session.sessionId };
      await client.command('input.send', { target, mode: 'queue', text: 'Test.' }, 'input');
      await vi.waitFor(() =>
        expect(runtime.harness.currentTask(session.sessionId)?.status).toBe('succeeded'),
      );
      const task = runtime.harness.currentTask(session.sessionId)!;
      const current = await client.query(
        'task.get',
        { workspaceId: 'ws', taskId: task.id },
        'task',
      );
      if (scenario === 'correlated' || scenario === 'unlinked') {
        runtime.harness.putJournal({
          ...task,
          kind: 'journal',
          id: 'test-unknown',
          revision: 0,
          taskId: task.id,
          executionId: current!.executionId,
          type: 'tool.started',
          data: {
            invocationId: 'call',
            effect: 'write',
            ...(scenario === 'correlated' ? { operationId: 'operation' } : {}),
          },
        });
      }
      const receipt = await client.stopTask('stop', {
        target: {
          ...target,
          taskId: task.id,
          executionId: current!.executionId,
          expectedRevision: current!.revision,
        },
        reason: 'Stop.',
      });
      expect(receipt.unsettled).toBe(
        scenario === 'unreported' || scenario === 'unlinked'
          ? null
          : scenario === 'pending'
            ? 0
            : 1,
      );
      expect(receipt.drained).toBe(scenario !== 'unreported' && scenario !== 'pending');
    } finally {
      await service.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  15000,
);
