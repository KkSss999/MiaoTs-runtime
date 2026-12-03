import { writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from './vitest-compat';
import { StorageMigrationError } from '../src/foundation/contracts/storage-migration';
import {
  openAgentDatabase as openFromRoot,
  type AgentProviderConfig,
  type ProviderApiFormat,
} from '../src/index';
import { openAgentDatabase as openFromService } from '../src/server/index';
import {
  openAgentDatabase,
  type AgentDatabaseBackupInfo,
} from '../src/storage/open-agent-database';

const storageKey = new Uint8Array(32).fill(9);

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'miao-open-agent-database-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function userTables(file: string): string[] {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return (
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
  } finally {
    database.close();
  }
}

describe('openAgentDatabase', () => {
  it('backs up and migrates a version 8 file before paging its unchanged transcript', async () => {
    await withDirectory(async (directory) => {
      const file = join(directory, 'agent.sqlite');
      const initial = openAgentDatabase({ path: file, storageKey });
      const identity = initial.persistence.identities.create({
        id: 'agent',
        workspaceId: 'workspace',
        parentAgentId: null,
        name: 'Host',
      });
      await initial.persistence.sessions.save({
        id: 'session',
        agentId: identity.id,
        workspaceId: 'workspace',
        model: { providerId: 'fixture', modelId: 'stub', thinkingLevel: 'off' },
        createdAt: 1,
        updatedAt: 2,
      });
      const messages = Array.from({ length: 300 }, (_, i) => ({
        role: 'user' as const,
        content: `migration-message-${i}`,
        timestamp: i,
      }));
      await initial.persistence.sessions.saveTranscript({
        sessionId: 'session',
        messages,
        updatedAt: 3,
      });
      initial.close();
      const old = new DatabaseSync(file);
      const original = old
        .prepare('SELECT body FROM transcripts WHERE session_id=?')
        .get('session') as { body: Uint8Array };
      old.exec(`DROP TRIGGER miao_transcript_pages_insert;
        DROP TRIGGER miao_transcript_pages_update;
        DROP TRIGGER miao_transcript_pages_delete;
        DROP TABLE agent_transcript_pages;
        DROP TABLE agent_transcript_page_sets;
        DELETE FROM schema_migrations WHERE scope='agent-sessions' AND version=9;`);
      old.close();
      const beforeBackups = (await readdir(directory)).filter((name) => name.startsWith('backup-'));
      const migrated = openAgentDatabase({ path: file, storageKey });
      try {
        expect(
          await migrated.persistence.sessions.readTranscriptRange!('session', {
            from: 60,
            limit: 10,
          }),
        ).toEqual({
          start: 60,
          total: 300,
          messages: messages.slice(60, 70),
        });
      } finally {
        migrated.close();
      }
      const afterBackups = (await readdir(directory)).filter((name) => name.startsWith('backup-'));
      expect(afterBackups).toHaveLength(beforeBackups.length + 1);
      const verify = new DatabaseSync(file);
      try {
        const after = verify
          .prepare('SELECT body FROM transcripts WHERE session_id=?')
          .get('session') as { body: Uint8Array };
        expect(Buffer.from(after.body)).toEqual(Buffer.from(original.body));
      } finally {
        verify.close();
      }
    });
  });

  it('is the same function on the root and service entries', () => {
    expect(openFromRoot).toBe(openAgentDatabase);
    expect(openFromService).toBe(openAgentDatabase);
    const format: ProviderApiFormat = 'openai-completions';
    const provider: AgentProviderConfig = {
      id: 'gateway',
      name: 'Gateway',
      baseUrl: 'https://example.test/v1',
      apiFormat: format,
      enabled: true,
    };
    expect(provider.id).toBe('gateway');
  });

  it('creates a file, backs it up beside that file, and reopens the same records', async () => {
    await withDirectory(async (directory) => {
      const nested = join(directory, 'nested');
      await mkdir(nested);
      const file = join(nested, 'agent.sqlite');
      const opened = openAgentDatabase({ path: file, storageKey });
      const created = opened.persistence.identities.create({
        workspaceId: 'workspace',
        parentAgentId: null,
        name: 'Host',
      });
      opened.persistence.requests.begin({
        requestId: 'request-1',
        generation: 'generation-1',
        name: 'service.start',
        fingerprint: 'fingerprint-1',
        status: 'pending',
        revision: 0,
        response: null,
      });
      opened.close();
      opened.close();

      const backups = (await readdir(nested)).filter((name) => name.startsWith('backup-'));
      expect(backups).toEqual([expect.stringMatching(/^backup-[0-9a-f-]{36}\.sqlite$/)]);
      expect((await readdir(directory)).some((name) => name.startsWith('backup-'))).toBe(false);
      expect(userTables(join(nested, backups[0]!))).toEqual([]);
      expect(userTables(file)).toEqual(
        expect.arrayContaining(['agents', 'agent_service_requests', 'schema_migrations']),
      );

      let calls = 0;
      const reopened = openAgentDatabase({
        path: file,
        storageKey,
        backup() {
          calls += 1;
          return join(nested, 'unused-backup.sqlite');
        },
      });
      try {
        expect(calls).toBe(0);
        expect(await reopened.persistence.identities.get(created.id)).toMatchObject({
          name: 'Host',
        });
        expect(reopened.persistence.requests.get('request-1')).toMatchObject({
          requestId: 'request-1',
          status: 'pending',
        });
      } finally {
        reopened.close();
      }
    });
  });

  it('calls a custom backup once and keeps the file it returns', async () => {
    await withDirectory(async (directory) => {
      const calls: AgentDatabaseBackupInfo[] = [];
      const backup = join(directory, 'custom-backup.sqlite');
      const opened = openAgentDatabase({
        path: join(directory, 'agent.sqlite'),
        storageKey,
        backup(info) {
          calls.push(info);
          writeFileSync(backup, 'snapshot');
          return backup;
        },
      });
      try {
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ scope: 'agent-registry', fromVersion: 0 });
        expect(calls[0]!.toVersion).toBeGreaterThan(0);
      } finally {
        opened.close();
      }
      expect(userTables(join(directory, 'agent.sqlite'))).toContain('schema_migrations');
      expect(await readFile(backup, 'utf8')).toBe('snapshot');
    });
  });

  it('leaves the original file unmigrated when backup throws', async () => {
    await withDirectory(async (directory) => {
      const file = join(directory, 'agent.sqlite');
      let caught: unknown;
      try {
        openAgentDatabase({
          path: file,
          storageKey,
          backup() {
            throw new Error('disk full');
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(StorageMigrationError);
      if (!(caught instanceof StorageMigrationError)) return;
      expect(caught.code).toBe('BACKUP_FAILED');
      expect(caught.message).toBe('Cannot back up database');
      expect(caught.cause).toMatchObject({ message: 'disk full' });
      expect(userTables(file)).toEqual([]);

      const opened = openAgentDatabase({ path: file, storageKey });
      try {
        expect(
          opened.persistence.identities.create({
            workspaceId: 'workspace',
            parentAgentId: null,
            name: 'Host',
          }).name,
        ).toBe('Host');
      } finally {
        opened.close();
      }
    });
  });

  it('rejects a storage key that is not 32 bytes before opening the file', async () => {
    await withDirectory(async (directory) => {
      const file = join(directory, 'agent.sqlite');
      const opened = openAgentDatabase({ path: file, storageKey });
      const created = opened.persistence.identities.create({
        workspaceId: 'workspace',
        parentAgentId: null,
        name: 'Host',
      });
      opened.close();
      const before = (await readdir(directory)).sort();
      for (const length of [0, 16, 31, 33]) {
        expect(() => openAgentDatabase({ path: file, storageKey: new Uint8Array(length) })).toThrow(
          'Agent storage key must be 32 bytes.',
        );
      }
      expect(() =>
        openAgentDatabase({
          path: join(directory, 'other.sqlite'),
          storageKey: new Uint8Array(31),
        }),
      ).toThrow('Agent storage key must be 32 bytes.');
      expect((await readdir(directory)).sort()).toEqual(before);

      const reopened = openAgentDatabase({
        path: file,
        storageKey,
        backup() {
          throw new Error('should not back up');
        },
      });
      try {
        expect(await reopened.persistence.identities.get(created.id)).toMatchObject({
          name: 'Host',
        });
      } finally {
        reopened.close();
      }
    });
  });

  it('rejects an in-memory or empty path', () => {
    expect(() => openAgentDatabase({ path: ':memory:', storageKey })).toThrow(
      'Agent database path must be a filesystem file.',
    );
    expect(() => openAgentDatabase({ path: ' :memory: ', storageKey })).toThrow(
      'Agent database path must be a filesystem file.',
    );
    expect(() => openAgentDatabase({ path: '', storageKey })).toThrow(
      'Agent database path is required.',
    );
    expect(() => openAgentDatabase({ path: '   ', storageKey })).toThrow(
      'Agent database path is required.',
    );
  });
});
