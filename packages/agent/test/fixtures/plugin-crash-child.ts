import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { createAgentApplication } from '../../src/server/agent-application';
import { createSqliteAgentPersistence } from '../../src/storage/agent-persistence';
import { bindMigrationBackup } from '../../src/foundation/storage';
import type { SqliteDatabase } from '../../src/foundation/contracts/sqlite';
import type { AgentServiceRequest } from '../../src/contracts/agent-service';
import { createAgent } from '../../src/agent/agent-factory';
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
} from '../../src/model/native';

const databasePath = process.argv[2]!;
const database = new DatabaseSync(databasePath);
bindMigrationBackup(database as unknown as SqliteDatabase, {
  backup() {
    const backup = `${databasePath}.${randomUUID()}.backup`;
    database.prepare('VACUUM INTO ?').run(backup);
    return backup;
  },
});
const persistence = createSqliteAgentPersistence(
  database as unknown as SqliteDatabase,
  new Uint8Array(32).fill(9),
);
const app = createAgentApplication({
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
      bindings: {
        actions: {
          write: async (_args, context) => {
            process.send?.({
              type: 'dispatched',
              binding: context.binding,
              callId: context.callId,
            });
            return new Promise<never>(() => {});
          },
        },
      },
    },
  ],
  runtime: {
    faux: true,
    env: {},
    includeTestTools: false,
    createAgent: (options) => {
      let requests = 0;
      return createAgent({
        ...options,
        streamFn: () => {
          const message =
            requests++ === 0
              ? fauxAssistantMessage(fauxToolCall('write_item', {}, { id: 'crash-call' }), {
                  stopReason: 'toolUse',
                })
              : fauxAssistantMessage('done');
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          stream.push({
            type: 'done',
            reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
            message,
          });
          return stream;
        },
      });
    },
  },
});

const status = await app.start();
async function command(name: string, payload: unknown, requestId: string): Promise<any> {
  const response = await app.service.handle({
    protocol: 1,
    kind: 'command',
    name,
    requestId,
    generation: status.generation,
    payload,
  } as AgentServiceRequest);
  if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
  return response.result;
}
const { identity } = await command(
  'identity.create',
  { workspaceId: 'workspace', parentAgentId: null, name: 'Agent' },
  'crash-identity',
);
const { session } = await command(
  'session.create',
  { workspaceId: 'workspace', agentId: identity.agentId },
  'crash-session',
);
const target = {
  workspaceId: session.workspaceId,
  agentId: session.agentId,
  sessionId: session.sessionId,
};
process.send?.({ type: 'ready', generation: status.generation, target });
await command('input.send', { target, text: 'write once', mode: 'queue' }, 'crash-input');
await new Promise(() => {});
