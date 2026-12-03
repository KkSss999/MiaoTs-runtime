import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { bindMigrationBackup } from '../../src/foundation/storage';
import type { SqliteDatabase } from '../../src/foundation/contracts/sqlite';
import { createSqliteAgentPersistence } from '../../src/storage/agent-persistence';
import { SessionInputQueue, type InputHost } from '../../src/runtime/input-queue';

const file = process.argv[2]!;
const database = new DatabaseSync(file);
bindMigrationBackup(database as unknown as SqliteDatabase, {
  backup() {
    const backup = `${file}.${randomUUID()}.backup`;
    database.prepare('VACUUM INTO ?').run(backup);
    return backup;
  },
});
const persistence = createSqliteAgentPersistence(
  database as unknown as SqliteDatabase,
  new Uint8Array(32).fill(9),
);
persistence.identities.create({
  id: 'agent',
  workspaceId: 'workspace',
  parentAgentId: null,
  name: 'Agent',
});
await persistence.sessions.save({
  id: 'session',
  workspaceId: 'workspace',
  agentId: 'agent',
  model: { providerId: 'faux', modelId: 'faux' },
  createdAt: 1,
  updatedAt: 1,
});
const host: InputHost = {
  state: () => ({ running: false, writeInFlight: false, runId: null }),
  load: (session) => persistence.sessions.loadInputJournal!(session),
  save: (session, journal) => persistence.sessions.saveInputJournal!(session, journal),
  prompt: async (_session, _text, _images, _delivery, inputId) => {
    process.send?.({ type: 'answer-dispatched', inputId });
    await new Promise(() => {});
  },
  accepted: () => false,
  steer: () => {},
  replaceSteers: () => {},
  clear: () => {},
  abort: async () => {},
  idle: async () => {},
  changed: () => {},
  delivered: () => {},
  validate: () => {},
};
await new SessionInputQueue(host).send(
  { sessionId: 'session', requestId: 'answer-request', mode: 'steer', text: 'answer' },
  'owner',
  undefined,
  { ownerAnswer: { kind: 'owner-answer', requestId: 'question', toolCallId: 'call' } },
);
