import { DatabaseSync } from 'node:sqlite';
import { brotliCompressSync } from 'node:zlib';
import { describe, expect, it, vi } from './vitest-compat';
import type { AgentMessage } from '../src/core';
import {
  safeAgentError,
  type MiaoAgentSession,
  type SqliteDatabase,
  type SqliteStatement,
} from '../src/foundation/contracts';
import {
  canonicalizeAgentTerminalError,
  MemoryAgentSessionStore,
} from '../src/sessions/session-store';
import { SqliteAgentSessionStore } from '../src/sessions/sqlite-session-store';
import { AgentStorageCipher } from '../src/storage/storage-cipher';
import { AGENT_REGISTRY_SCHEMA_DDL } from '../src/sessions/sqlite-agent-registry';
import { createInlineResult } from '../src/results/inline-result';
import { buildPresentResult } from './fixtures/result-builders';
import { runStorageMigrations } from '../src/foundation/storage';
import type { AgentInputTransferReceipt, InputJournal } from '../src/runtime/input-queue';

const storageKey = Buffer.alloc(32, 7);

it('pages large raw transcripts without decoding the full blob again, and invalidates pages on replacement', async () => {
  const db = openSqlite();
  let decodes = 0;
  const codec = {
    encode: async (value: unknown) => Buffer.from(JSON.stringify(value)),
    decode: async <T>(bytes: Uint8Array): Promise<T> => {
      decodes++;
      return JSON.parse(Buffer.from(bytes).toString()) as T;
    },
  };
  try {
    const store = new SqliteAgentSessionStore(db, storageKey, codec);
    await store.save(session());
    const history = messages(5000);
    history[127] = {
      role: 'toolResult',
      toolCallId: 'call-127',
      toolName: 'read',
      content: [{ type: 'text', text: 'private receipt payload' }],
      details: { receipt: 'receipt-127' },
      isError: false,
      timestamp: 127,
    } as AgentMessage;
    await store.saveTranscript({ sessionId: 's_1', messages: history, updatedAt: 10 });
    const revision = await store.revision('s_1');
    expect(await store.readTranscriptRange('s_1', { from: 120, limit: 20 })).toEqual({
      start: 120,
      total: history.length,
      messages: history.slice(120, 140),
    });
    expect(decodes).toBe(1);
    expect(await store.revision('s_1')).toBe(revision);
    expect(await store.readTranscriptRange('s_1', { before: 130, limit: 8 })).toEqual({
      start: 122,
      total: history.length,
      messages: history.slice(122, 130),
    });
    const reopened = new SqliteAgentSessionStore(db, storageKey, codec);
    expect(await reopened.readTranscriptRange('s_1', { limit: 7 })).toEqual({
      start: 4993,
      total: 5000,
      messages: history.slice(-7),
    });
    expect(decodes).toBe(1);
    const raw = db
      .prepare('SELECT body FROM agent_transcript_pages WHERE session_id=? AND start=?')
      .get('s_1', 64) as { body: Uint8Array };
    expect(Buffer.from(raw.body).toString('utf8')).not.toContain('private receipt payload');
    db.prepare('DELETE FROM agent_transcript_pages WHERE session_id=? AND start=?').run('s_1', 64);
    expect(await reopened.readTranscriptRange('s_1', { from: 120, limit: 20 })).toBeUndefined();
    expect((await reopened.loadTranscript('s_1'))?.messages).toEqual(history);
    expect(await reopened.readTranscriptRange('s_1', { from: 120, limit: 20 })).toEqual({
      start: 120,
      total: 5000,
      messages: history.slice(120, 140),
    });
    const replacement = [{ role: 'user' as const, content: 'replacement', timestamp: 1 }];
    await reopened.saveTranscript({ sessionId: 's_1', messages: replacement, updatedAt: 10 });
    expect(await reopened.readTranscriptRange('s_1', { limit: 10 })).toEqual({
      start: 0,
      total: 1,
      messages: replacement,
    });
    expect(decodes).toBe(4);
    await reopened.delete('s_1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_transcript_pages').get()).toMatchObject({
      n: 0,
    });
  } finally {
    db.close();
  }
});

it('migrates a version 8 transcript without rewriting its authoritative bytes or revision', async () => {
  const db = openSqlite();
  try {
    const store = new SqliteAgentSessionStore(db, storageKey);
    await store.save(session());
    const history = messages(300);
    await store.saveTranscript({ sessionId: 's_1', messages: history, updatedAt: 42 });
    const before = db.prepare('SELECT body FROM transcripts WHERE session_id=?').get('s_1') as {
      body: Uint8Array;
    };
    const revision = await store.revision('s_1');
    db.exec(`DROP TRIGGER miao_transcript_pages_insert;
      DROP TRIGGER miao_transcript_pages_update;
      DROP TRIGGER miao_transcript_pages_delete;
      DROP TABLE agent_transcript_pages;
      DROP TABLE agent_transcript_page_sets;
      DELETE FROM schema_migrations WHERE scope='agent-sessions' AND version=9;`);
    const migrated = new SqliteAgentSessionStore(db, storageKey);
    expect(await migrated.readTranscriptRange('s_1', { before: 140, limit: 25 })).toEqual({
      start: 115,
      total: 300,
      messages: history.slice(115, 140),
    });
    const after = db.prepare('SELECT body FROM transcripts WHERE session_id=?').get('s_1') as {
      body: Uint8Array;
    };
    expect(Buffer.from(after.body)).toEqual(Buffer.from(before.body));
    expect(await migrated.revision('s_1')).toBe(revision);
  } finally {
    db.close();
  }
});

it('does not publish an index built from a transcript replaced during decoding', async () => {
  const db = openSqlite();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let block = true;
  const codec = {
    encode: async (value: unknown) => Buffer.from(JSON.stringify(value)),
    decode: async <T>(bytes: Uint8Array): Promise<T> => {
      if (block) {
        block = false;
        entered();
        await gate;
      }
      return JSON.parse(Buffer.from(bytes).toString()) as T;
    },
  };
  try {
    const store = new SqliteAgentSessionStore(db, storageKey, codec);
    await store.save(session());
    await store.saveTranscript({ sessionId: 's_1', messages: messages(130), updatedAt: 1 });
    const reading = store.readTranscriptRange('s_1', { limit: 5 });
    await started;
    const replacement = messages(3);
    await store.saveTranscript({ sessionId: 's_1', messages: replacement, updatedAt: 1 });
    release();
    expect(await reading).toBeUndefined();
    expect(await store.readTranscriptRange('s_1', { limit: 5 })).toEqual({
      start: 0,
      total: 3,
      messages: replacement,
    });
  } finally {
    release();
    db.close();
  }
});

it('atomically compare-and-swaps both input journals and survives a store reopen', async () => {
  const db = openSqlite();
  try {
    const store = new SqliteAgentSessionStore(db, storageKey);
    await store.save(session('old'));
    await store.save(session('new'));
    const message = {
      id: 'input-1',
      sessionId: 'new',
      text: 'move me',
      images: [],
      source: 'owner' as const,
      createdAt: 1,
      updatedAt: 2,
    };
    const transfer: AgentInputTransferReceipt = {
      requestId: 'move',
      sourceSessionId: 'old',
      targetSessionId: 'new',
      migrationId: 'migration',
      stoppedTaskId: null,
      sourceRevision: 1,
      targetRevision: 1,
      status: 'transferred',
      inputs: [
        {
          inputId: 'input-1',
          originalRequestId: 'input-request',
          sourceTaskId: null,
          message,
          deliveryState: 'pending',
        },
      ],
    };
    const source: InputJournal = {
      revision: 1,
      state: { sessionId: 'old', pending: [], paused: null, writeInFlight: false },
      receipts: {
        'input-request': {
          signature: 'sig',
          receipt: {
            inputId: 'input-1',
            sessionId: 'old',
            requested: 'queue',
            applied: 'queue',
            redirect: null,
          },
        },
      },
      delivered: [],
      inputRedirect: { requestId: 'move', targetSessionId: 'new' },
      transfers: { move: transfer },
    };
    const target: InputJournal = {
      revision: 1,
      state: { sessionId: 'new', pending: [], paused: 'owner', writeInFlight: false },
      receipts: {},
      delivered: [],
      migrationHolds: { migration: null },
      transfers: { move: transfer },
    };
    await store.transferInputJournals!({
      sourceSessionId: 'old',
      expectedSourceRevision: 0,
      sourceJournal: source,
      targetSessionId: 'new',
      expectedTargetRevision: 0,
      targetJournal: target,
    });
    const reopened = new SqliteAgentSessionStore(db, storageKey);
    expect(await reopened.loadInputJournal('old')).toEqual(source);
    expect(await reopened.loadInputJournal('new')).toEqual(target);
    await expect(
      reopened.transferInputJournals!({
        sourceSessionId: 'old',
        expectedSourceRevision: 0,
        sourceJournal: source,
        targetSessionId: 'new',
        expectedTargetRevision: 0,
        targetJournal: target,
      }),
    ).rejects.toMatchObject({ code: 'AGENT_INPUT_REVISION_CONFLICT' });
    expect(await reopened.loadInputJournal('old')).toEqual(source);
    expect(await reopened.loadInputJournal('new')).toEqual(target);
  } finally {
    db.close();
  }
});

it('fences older session stores before they can read a unified input journal', async () => {
  const db = openSqlite();
  try {
    const store = new SqliteAgentSessionStore(db, storageKey);
    await store.save(session());
    expect(
      (
        db
          .prepare(
            "SELECT MAX(version) AS version FROM schema_migrations WHERE scope='agent-sessions'",
          )
          .get() as { version: number }
      ).version,
    ).toBe(9);
    expect(() =>
      runStorageMigrations(db, {
        scope: 'agent-sessions',
        migrations: Array.from({ length: 7 }, (_, index) => ({
          version: index + 1,
          name: `old-${index}`,
          up: () => {},
        })),
      }),
    ).toThrow(/newer|exceeds/i);
    expect(await store.load('s_1')).toEqual(session());
  } finally {
    db.close?.();
  }
});

it('persists a UI cutoff separately from provider history in the encrypted transcript', async () => {
  const db = openSqlite(),
    store = new SqliteAgentSessionStore(db, storageKey),
    record = session();
  await store.save(record);
  await store.saveTranscript({
    sessionId: record.id,
    messages: messages(4),
    contextStartIndex: 4,
    displayStartIndex: 4,
    updatedAt: 99,
    display: {
      session: record,
      state: { sessionId: record.id, status: 'idle', model: record.model, updatedAt: 99 },
      messages: [],
    },
  });
  const reopened = new SqliteAgentSessionStore(db, storageKey);
  expect(await reopened.loadTranscript(record.id)).toMatchObject({
    contextStartIndex: 4,
    displayStartIndex: 4,
    messages: expect.any(Array),
  });
  expect((await reopened.loadTranscript(record.id))?.messages).toHaveLength(4);
  expect(reopened.readConversation(record.id, record.workspaceId)).toMatchObject({
    total: 0,
    start: 0,
    messages: [],
  });
  db.close?.();
});

/** `node:sqlite` adapter, so the store is exercised against a real engine. */
function openSqlite(): SqliteDatabase {
  const db = new DatabaseSync(':memory:');
  db.exec(AGENT_REGISTRY_SCHEMA_DDL);
  db.exec(`INSERT INTO agents
    (id, workspace_id, kind, parent_agent_id, name, status, created_at, updated_at)
    VALUES ('ag_test', 'ws_1', 'manager', NULL, 'Test Manager', 'active', 1, 1)`);
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql): SqliteStatement => {
      const statement = db.prepare(sql);
      return {
        run: (...params: unknown[]) => {
          const result = statement.run(...(params as never[]));
          return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
        },
        get: (...params: unknown[]) => statement.get(...(params as never[])),
        all: (...params: unknown[]) => statement.all(...(params as never[])),
      };
    },
    close: () => db.close(),
  };
}

function session(id = 's_1'): MiaoAgentSession {
  return {
    id,
    agentId: 'ag_test',
    workspaceId: 'ws_1',
    model: {
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-v4.1-flash',
      thinkingLevel: 'off',
    },
    title: 'A session',
    createdAt: 1,
    updatedAt: 2,
  };
}

function messages(count: number): AgentMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: [
      {
        type: 'text',
        text:
          index % 2 === 0
            ? `question ${index}`
            : `[re_${index.toString(16).padStart(20, '0')}] link name="Product ${index}" href="/p/${index}"`,
      },
    ],
    timestamp: index,
  })) as unknown as AgentMessage[];
}

describe('SqliteAgentSessionStore', () => {
  it('migrates existing Sessions and atomically binds model selection to identity and revision', async () => {
    const db = openSqlite(),
      first = new SqliteAgentSessionStore(db, storageKey);
    await first.save(session());
    const originalMessages = messages(3);
    await first.saveTranscript({ sessionId: 's_1', messages: originalMessages, updatedAt: 10 });
    db.exec(
      "ALTER TABLE sessions DROP COLUMN model_options; DELETE FROM schema_migrations WHERE scope='agent-sessions' AND version>=7",
    );
    const store = new SqliteAgentSessionStore(db, storageKey);
    expect(await store.load('s_1')).toEqual(session());
    const expectedRevision = await store.revision('s_1');
    const model = {
      providerId: 'new-provider',
      modelId: 'new-model',
      thinkingLevel: 'high' as const,
      maxOutputTokens: 321,
    };
    const selected = await store.updateModel({
      sessionId: 's_1',
      workspaceId: 'ws_1',
      agentId: 'ag_test',
      expectedRevision,
      model,
      updatedAt: 20,
    });
    expect(selected).toMatchObject({ model, title: 'A session' });
    expect(await store.revision('s_1')).toBe(expectedRevision + 1);
    await expect(
      store.updateModel({
        sessionId: 's_1',
        workspaceId: 'ws_1',
        agentId: 'ag_test',
        expectedRevision,
        model,
        updatedAt: 21,
      }),
    ).rejects.toMatchObject({ code: 'SESSION_REVISION_CONFLICT' });
    await expect(
      store.updateModel({
        sessionId: 's_1',
        workspaceId: 'other',
        agentId: 'ag_test',
        expectedRevision: expectedRevision + 1,
        model,
        updatedAt: 21,
      }),
    ).rejects.toMatchObject({ code: 'SESSION_REVISION_CONFLICT' });
    const raw = db.prepare('SELECT model_options FROM sessions WHERE id=?').get('s_1') as {
      model_options: string;
    };
    expect(raw.model_options).toMatch(/^enc:v1:/);
    expect(await new SqliteAgentSessionStore(db, storageKey).load('s_1')).toMatchObject({ model });
    expect((await store.loadTranscript('s_1'))?.messages).toEqual(originalMessages);
    db.close();
  });

  it('reads model options written under the Desktop storage identity', async () => {
    const db = openSqlite(),
      store = new SqliteAgentSessionStore(db, storageKey);
    await store.save(session());
    const cipher = new AgentStorageCipher(storageKey);
    db.prepare('UPDATE sessions SET model_options=? WHERE id=?').run(
      cipher.encryptText(
        JSON.stringify({ maxOutputTokens: 222 }),
        'vendlinc:session:s_1:model_options:v1',
      ),
      's_1',
    );
    expect((await store.load('s_1'))?.model.maxOutputTokens).toBe(222);
    db.close();
  });
  it('canonicalizes terminal error text by allowed code and rejects invalid run identity', () => {
    expect(
      canonicalizeAgentTerminalError({
        runId: 'run-safe',
        code: 'EMPTY_RESPONSE',
        message: 'provider token=private',
      }),
    ).toEqual({ runId: 'run-safe', ...safeAgentError('EMPTY_RESPONSE') });
    expect(
      canonicalizeAgentTerminalError({
        runId: 'run-safe',
        code: 'PRIVATE_ERROR',
        message: 'private',
      }),
    ).toBeUndefined();
    expect(
      canonicalizeAgentTerminalError({ runId: '   ', code: 'EMPTY_RESPONSE', message: 'private' }),
    ).toBeUndefined();
    expect(
      canonicalizeAgentTerminalError({
        runId: 'r'.repeat(201),
        code: 'EMPTY_RESPONSE',
        message: 'private',
      }),
    ).toBeUndefined();
  });

  it('migrates a legacy unencrypted transcript and its summary metadata', async () => {
    const db = openSqlite();
    const first = new SqliteAgentSessionStore(db, storageKey);
    await first.save(session());
    const transcriptMessages = messages(3);
    db.prepare(
      'INSERT INTO transcripts (session_id, updated_at, message_count, body, meta) VALUES (?, ?, ?, ?, ?)',
    ).run(
      's_1',
      12,
      transcriptMessages.length,
      brotliCompressSync(Buffer.from(JSON.stringify({ messages: transcriptMessages }))),
      JSON.stringify({ usage: { total: { tokens: { total: 123 } } } }),
    );
    db.exec("DELETE FROM schema_migrations WHERE scope='agent-sessions'");
    const migrated = new SqliteAgentSessionStore(db, storageKey);
    expect((await migrated.loadTranscript('s_1'))?.messages).toEqual(transcriptMessages);
    expect((await migrated.loadTranscript('s_1'))?.terminalError).toBeUndefined();
    const raw = db
      .prepare('SELECT body, meta FROM transcripts WHERE session_id = ?')
      .get('s_1') as { body: Uint8Array; meta: string };
    expect(Buffer.from(raw.body).subarray(0, 4).toString('ascii')).toBe('RSE1');
    expect(raw.meta).toMatch(/^enc:v1:/);
    db.close();
  });

  it('encrypts session metadata and transcripts, and authenticates the key before exposing data', async () => {
    const db = openSqlite();
    const store = new SqliteAgentSessionStore(db, storageKey);
    await store.save(session());
    await store.saveTranscript({ sessionId: 's_1', messages: messages(2), updatedAt: 9 });
    const rawSession = db
      .prepare('SELECT title, model_provider, model_id FROM sessions WHERE id = ?')
      .get('s_1');
    const rawTranscript = db
      .prepare('SELECT body, meta FROM transcripts WHERE session_id = ?')
      .get('s_1') as { body: Uint8Array; meta: string };
    expect(JSON.stringify(rawSession)).not.toContain('A session');
    expect(JSON.stringify(rawSession)).not.toContain('openrouter');
    expect(Buffer.from(rawTranscript.body).toString('utf8')).not.toContain('user');
    expect(rawTranscript.meta).toMatch(/^enc:v1:/);
    const beforeWrongKey = Buffer.from(rawTranscript.body);
    expect(() => new SqliteAgentSessionStore(db, Buffer.alloc(32, 8))).toThrow();
    expect(
      Buffer.from(
        (
          db.prepare('SELECT body FROM transcripts WHERE session_id = ?').get('s_1') as {
            body: Uint8Array;
          }
        ).body,
      ),
    ).toEqual(beforeWrongKey);
    expect(await store.load('s_1')).toEqual(session());
    expect((await store.loadTranscript('s_1'))?.messages).toEqual(messages(2));
    db.close();
  });

  it('round-trips a session record', async () => {
    const store = new SqliteAgentSessionStore(openSqlite(), storageKey);
    await store.save(session());

    const loaded = await store.load('s_1');
    expect(loaded).toEqual(session());
    expect(await store.list()).toHaveLength(1);

    await store.delete('s_1');
    expect(await store.load('s_1')).toBeUndefined();
  });

  it('round-trips a transcript through compression', async () => {
    const store = new SqliteAgentSessionStore(openSqlite(), storageKey);
    await store.save(session());
    const original = messages(20);

    await store.saveTranscript({
      sessionId: 's_1',
      messages: original,
      updatedAt: 5,
      usage: {
        total: {
          tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 12 },
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
        },
        lastTurn: undefined,
        contextTokens: 12,
        contextWindow: 1_000_000,
        turns: 3,
      },
      context: {
        compactions: 1,
        elidedObservations: 2,
        summarizedMessages: 4,
        tokensBefore: 900,
        tokensAfter: 300,
        summarized: true,
      },
      terminalError: { runId: 'run-terminal-error', ...safeAgentError('TRUNCATED_RESPONSE') },
    });

    const loaded = await store.loadTranscript('s_1');
    expect(loaded?.messages).toEqual(original);
    expect(loaded?.updatedAt).toBe(5);
    expect(loaded?.usage?.turns).toBe(3);
    expect(loaded?.context?.compactions).toBe(1);
    expect(loaded?.terminalError).toEqual({
      runId: 'run-terminal-error',
      ...safeAgentError('TRUNCATED_RESPONSE'),
    });
  });

  it('stores the transcript smaller than its JSON, and lists it without the payload', async () => {
    const db = openSqlite();
    const store = new SqliteAgentSessionStore(db, storageKey);
    await store.save(session());

    const transcript = messages(400);
    const rawBytes = JSON.stringify(transcript).length;
    await store.saveTranscript({ sessionId: 's_1', messages: transcript, updatedAt: 5 });

    const summaries = await store.listTranscripts();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.messageCount).toBe(400);
    // Compression is the entire point: SQLite itself compresses nothing.
    expect(summaries[0]!.storedBytes).toBeLessThan(rawBytes / 5);
    expect(summaries[0]!.storedBytes).toBeGreaterThan(0);
  });

  it('replaces the previous transcript rather than appending', async () => {
    const store = new SqliteAgentSessionStore(openSqlite(), storageKey);
    await store.save(session());
    await store.saveTranscript({ sessionId: 's_1', messages: messages(4), updatedAt: 1 });
    await store.saveTranscript({ sessionId: 's_1', messages: messages(6), updatedAt: 2 });

    const loaded = await store.loadTranscript('s_1');
    expect(loaded?.messages).toHaveLength(6);
    expect(await store.listTranscripts()).toHaveLength(1);
  });

  it('keeps transcripts of different sessions apart', async () => {
    const store = new SqliteAgentSessionStore(openSqlite(), storageKey);
    await store.save(session('s_1'));
    await store.save(session('s_2'));
    await store.saveTranscript({ sessionId: 's_1', messages: messages(2), updatedAt: 1 });
    await store.saveTranscript({ sessionId: 's_2', messages: messages(8), updatedAt: 2 });

    expect((await store.loadTranscript('s_1'))?.messages).toHaveLength(2);
    expect((await store.loadTranscript('s_2'))?.messages).toHaveLength(8);
  });

  it('serialises concurrent writes to the same session', async () => {
    const store = new SqliteAgentSessionStore(openSqlite(), storageKey);
    await store.save(session());

    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.saveTranscript({ sessionId: 's_1', messages: messages(index + 1), updatedAt: index }),
      ),
    );

    // Whichever write landed last, the row is intact and readable.
    const loaded = await store.loadTranscript('s_1');
    expect(loaded).toBeDefined();
    expect((await store.listTranscripts())[0]!.messageCount).toBeGreaterThan(0);
  });
});

it('coalesces queued checkpoints and lets a later checkpoint recover from a codec failure', async () => {
  const encode = vi.fn(async (value: unknown) =>
    brotliCompressSync(Buffer.from(JSON.stringify(value))),
  );
  const store = new SqliteAgentSessionStore(openSqlite(), storageKey, {
    encode,
    decode: async <T>(value: Uint8Array) =>
      JSON.parse((await import('node:zlib')).brotliDecompressSync(value).toString()) as T,
  });
  await store.save(session());
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      store.saveTranscript({ sessionId: 's_1', messages: messages(i + 1), updatedAt: i }),
    ),
  );
  expect(encode).toHaveBeenCalledTimes(1);
  expect((await store.loadTranscript('s_1'))?.messages).toHaveLength(10);
  encode.mockRejectedValueOnce(new Error('codec failed'));
  await expect(
    store.saveTranscript({ sessionId: 's_1', messages: messages(11), updatedAt: 11 }),
  ).rejects.toThrow('codec failed');
  await store.saveTranscript({ sessionId: 's_1', messages: messages(12), updatedAt: 12 });
  expect((await store.loadTranscript('s_1'))?.messages).toHaveLength(12);
});

it('waits for a checkpoint before deleting its session so async compression cannot resurrect it', async () => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = new SqliteAgentSessionStore(openSqlite(), storageKey, {
    encode: async (value) => {
      await ready;
      return brotliCompressSync(Buffer.from(JSON.stringify(value)));
    },
    decode: async <T>(value: Uint8Array) =>
      JSON.parse((await import('node:zlib')).brotliDecompressSync(value).toString()) as T,
  });
  await store.save(session());
  const saved = store.saveTranscript({ sessionId: 's_1', messages: messages(1), updatedAt: 1 });
  const deleted = store.delete('s_1');
  release();
  await saved;
  await deleted;
  expect(await store.loadTranscript('s_1')).toBeUndefined();
});

it('authenticates encrypted sessions at startup without rewriting their transcript blobs', async () => {
  const database = openSqlite();
  const first = new SqliteAgentSessionStore(database, storageKey);
  await first.save(session());
  await first.saveTranscript({ sessionId: 's_1', messages: messages(3), updatedAt: 1 });
  let updates = 0;
  const prepare = database.prepare.bind(database);
  database.prepare = (sql) => {
    const statement = prepare(sql);
    if (/UPDATE (sessions|transcripts) SET/.test(sql)) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        updates++;
        return run(...args);
      };
    }
    return statement;
  };
  const restored = new SqliteAgentSessionStore(database, storageKey);
  expect(updates).toBe(0);
  expect((await restored.loadTranscript('s_1'))?.messages).toHaveLength(3);
  expect(() => new SqliteAgentSessionStore(database, new Uint8Array(32).fill(8))).toThrow();
});

it('reads bounded saved display pages without restoring provider context and rejects mixed revisions', async () => {
  const db = openSqlite();
  const store = new SqliteAgentSessionStore(db, storageKey);
  const record = session();
  await store.save(record);
  const displayMessages = Array.from({ length: 55 }, (_, i) => ({
    role: 'user' as const,
    text: `原始记录${i}`,
    transcriptStartIndex: i,
  }));
  await store.saveTranscript({
    sessionId: record.id,
    messages: messages(55),
    updatedAt: 42,
    display: {
      session: record,
      state: { sessionId: record.id, status: 'idle', model: record.model, updatedAt: 42 },
      messages: displayMessages,
    },
  });
  const latest = store.readConversation(record.id, record.workspaceId)!;
  expect(latest.messages).toEqual(displayMessages.slice(30));
  expect(latest.start).toBe(30);
  expect(latest.total).toBe(55);
  const middle = store.readConversation(
    record.id,
    record.workspaceId,
    latest.start,
    latest.revision,
  )!;
  const first = store.readConversation(
    record.id,
    record.workspaceId,
    middle.start,
    latest.revision,
  )!;
  expect([...first.messages, ...middle.messages, ...latest.messages]).toEqual(displayMessages);
  expect(() => store.readConversation(record.id, 'another-workspace')).toThrow('SESSION_NOT_FOUND');
  const raw = db.prepare('SELECT body FROM agent_display_pages LIMIT 1').get() as { body: string };
  expect(raw.body).not.toContain('原始记录');
  store.saveConversation(
    {
      session: record,
      state: { sessionId: record.id, status: 'idle', model: record.model, updatedAt: 42 },
      messages: displayMessages,
    },
    42,
  );
  expect(() =>
    store.readConversation(record.id, record.workspaceId, latest.start, latest.revision),
  ).toThrow('STALE_CONVERSATION_PAGE');
  await store.delete(record.id);
  expect(() => store.readConversation(record.id, record.workspaceId)).toThrow('SESSION_NOT_FOUND');
});

it('rebuilds legacy display pages and persists changes to earlier pages', async () => {
  const db = openSqlite();
  const store = new SqliteAgentSessionStore(db, storageKey);
  const record = session();
  await store.save(record);
  await store.saveTranscript({ sessionId: record.id, messages: messages(72), updatedAt: 42 });
  const old = Array.from({ length: 72 }, (_, index) => ({
    role: 'user' as const,
    text: `message-${index}`,
  }));
  const state = {
    sessionId: record.id,
    status: 'idle' as const,
    model: record.model,
    updatedAt: 42,
  };
  const cipher = new AgentStorageCipher(storageKey);
  db.prepare('INSERT INTO agent_display_metadata VALUES (?,?,?,?,?)').run(
    record.id,
    42,
    'old-revision',
    old.length,
    cipher.encryptText(JSON.stringify({ session: record, state }), `display:${record.id}:metadata`),
  );
  for (let end = old.length; end > 0; end -= 24) {
    const start = Math.max(0, end - 24);
    db.prepare('INSERT INTO agent_display_pages VALUES (?,?,?)').run(
      record.id,
      start,
      cipher.encryptText(
        JSON.stringify(old.slice(start, end)),
        `display:${record.id}:old-revision:${start}`,
      ),
    );
  }
  const next = [
    { ...old[0]!, text: 'corrected' },
    ...old.slice(1),
    { role: 'user' as const, text: 'new' },
  ];
  store.saveConversation({ session: record, state, messages: next }, 42);
  let before: number | undefined;
  let all: typeof next = [];
  do {
    const page = store.readConversation(record.id, record.workspaceId, before)!;
    all = [...(page.messages as typeof next), ...all];
    before = page.start || undefined;
  } while (before !== undefined);
  expect(all).toEqual(next);
  store.saveConversation(
    {
      session: record,
      state,
      messages: [{ ...next[0]!, text: 'repaired again' }, ...next.slice(1)],
    },
    42,
  );
  expect(store.readConversation(record.id, record.workspaceId, 24)?.messages[0]).toMatchObject({
    text: 'repaired again',
  });
  db.close();
});
it('does not expose a display snapshot older than the authoritative transcript', async () => {
  const store = new SqliteAgentSessionStore(openSqlite(), storageKey);
  const record = session();
  await store.save(record);
  await store.saveTranscript({ sessionId: record.id, messages: messages(1), updatedAt: 1 });
  store.saveConversation(
    {
      session: record,
      state: { sessionId: record.id, status: 'idle', model: record.model, updatedAt: 1 },
      messages: [{ role: 'assistant', text: '旧值' }],
    },
    1,
  );
  await store.saveTranscript({ sessionId: record.id, messages: messages(2), updatedAt: 2 });
  expect(store.readConversation(record.id, record.workspaceId)).toBeNull();
});

it('shows all tool-heavy history through 25 user turns and only pages after the 26th', async () => {
  const db = openSqlite(),
    store = new SqliteAgentSessionStore(db, storageKey),
    record = session();
  await store.save(record);
  const rows = Array.from({ length: 26 }, (_, turn) => [
    { role: 'user' as const, text: `用户 ${turn}` },
    ...Array.from({ length: 7 }, (_, step) => ({
      role: 'assistant' as const,
      text: `步骤 ${turn}:${step}`,
    })),
  ]).flat();
  const state = {
    sessionId: record.id,
    status: 'idle' as const,
    model: record.model,
    updatedAt: record.updatedAt,
  };
  for (const count of [1, 25, 26]) {
    store.saveConversation(
      { session: record, state, messages: rows.slice(0, count * 8) },
      record.updatedAt,
    );
    const page = store.readConversation(record.id, record.workspaceId)!;
    expect(page.start).toBe(count > 25 ? 8 : 0);
    expect(page.messages).toEqual(rows.slice(count > 25 ? 8 : 0, count * 8));
    if (page.start) {
      const older = store.readConversation(
        record.id,
        record.workspaceId,
        page.start,
        page.revision,
      )!;
      expect([...older.messages, ...page.messages]).toEqual(rows);
    }
  }
  db.close?.();
});

const inlineSession: MiaoAgentSession = {
  id: 'session',
  workspaceId: 'workspace',
  agentId: 'ag_test',
  model: { providerId: 'faux', modelId: 'faux-default' },
  createdAt: 1,
  updatedAt: 1,
};
const result = () =>
  createInlineResult(
    buildPresentResult({ builder: 'jev-study', input: { studyId: 'synthetic-study' } }),
    { sessionId: inlineSession.id, workspaceId: inlineSession.workspaceId },
    -1,
    5,
  );

describe.each(['memory', 'sqlite'] as const)('%s inline result archive', (kind) => {
  it('keeps immutable results, isolates workspaces and deletes sources with the session', async () => {
    const db = new DatabaseSync(':memory:');
    const key = Buffer.alloc(32, 9);
    const store =
      kind === 'memory'
        ? new MemoryAgentSessionStore()
        : new SqliteAgentSessionStore(db as unknown as SqliteDatabase, key);
    try {
      if (kind === 'sqlite')
        db.exec(
          "INSERT INTO agents (id, workspace_id, kind, parent_agent_id, name, status, created_at, updated_at) VALUES ('ag_test', 'workspace', 'manager', NULL, 'Manager', 'active', 1, 1)",
        );
      await store.save(inlineSession);
      const first = result();
      expect(await store.saveInlineResult(first)).toEqual(first);
      expect(await store.saveInlineResult(result())).toEqual(first);
      const conflict = result();
      conflict.requestHash = 'different';
      await expect(store.saveInlineResult(conflict)).rejects.toThrow('INLINE_RESULT_KEY_CONFLICT');
      const crossWorkspace = result();
      crossWorkspace.document.workspaceId = 'another';
      await expect(store.saveInlineResult(crossWorkspace)).rejects.toThrow(
        'INLINE_RESULT_SESSION_NOT_FOUND',
      );
      if (kind === 'sqlite') {
        const raw = db.prepare('SELECT body FROM agent_inline_results').get() as { body: string };
        expect(raw.body).not.toContain('knownUsdSubtotal');
        expect(raw.body).toMatch(/^enc:v1:/);
        expect(raw.body).not.toContain(first.document.content.title);
        const reopened = new SqliteAgentSessionStore(db as unknown as SqliteDatabase, key);
        expect(await reopened.listInlineResults(inlineSession.id)).toEqual([first]);
      }
      const copy = (await store.listInlineResults(inlineSession.id))[0]!;
      copy.document.content.title = 'changed';
      expect((await store.listInlineResults(inlineSession.id))[0]!.document.content.title).toBe(
        first.document.title,
      );
      await store.delete(inlineSession.id);
      expect(await store.listInlineResults(inlineSession.id)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
