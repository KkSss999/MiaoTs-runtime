import { decryptStoredText, decryptStoredBytes } from '../storage/legacy-aad';
import { runStorageMigrations, legacyColumns } from '../foundation/storage/index';
import { SessionDisplayStore, type SessionDisplay } from './session-display-store';
import { SessionTranscriptPages, TRANSCRIPT_PAGES_DDL } from './session-transcript-pages';
import { verifyInlineResult, type StoredInlineResult } from '../results/inline-result';
import type { InputJournal } from '../runtime/input-queue';
import { brotliCompress, brotliDecompress, constants } from 'node:zlib';
import { promisify } from 'node:util';
import type { AgentMessage } from '../core';
import type {
  MiaoAgentSession,
  MiaoContextState,
  MiaoSessionUsage,
  MiaoWorkflowRun,
  MiaoWorkflowStep,
  SqliteDatabase,
} from '../foundation/contracts/index';
import type {
  AgentSessionStore,
  AgentInputJournalTransfer,
  AgentTranscript,
  AgentTranscriptSummary,
  AgentTranscriptTerminalError,
} from './session-store';
import { applyAgentRegistrySchema } from './sqlite-agent-registry';
import { AgentStorageCipher } from '../storage/storage-cipher';

/**
 * Transcripts are JSON text with enormous internal repetition — a browser run
 * is mostly near-identical element lines — so the compression ratio is the
 * whole story (measured ~50x on a realistic browser session).
 *
 * SQLite itself compresses nothing: storing the same JSON as TEXT produced
 * 476 KB/session versus 10 KB as a brotli BLOB. Quality 4 rather than 11 because
 * quality 11 is ~250x slower to compress (24ms vs 0.1ms per 29 KB) for 23%
 * smaller output, and this runs on every turn.
 */
export const BROTLI_QUALITY = 4;

/** Session scope: 1 base tables, 2 Agent identities, 3 context cutoff, 4 encryption, 5 journals/results. */
export const SESSION_SCHEMA_VERSION = 9;

export const SESSION_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT    PRIMARY KEY,
  agent_id        TEXT,
  workspace_id    TEXT    NOT NULL,
  title           TEXT,
  model_provider  TEXT    NOT NULL,
  model_id        TEXT    NOT NULL,
  thinking_level  TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transcripts (
  session_id     TEXT    PRIMARY KEY,
  updated_at     INTEGER NOT NULL,
  message_count  INTEGER NOT NULL,
  tokens_total   INTEGER NOT NULL DEFAULT 0,
  cost_total     REAL    NOT NULL DEFAULT 0,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  context_start_index INTEGER NOT NULL DEFAULT 0,
  -- brotli(JSON.stringify(AgentMessage[]) + accounting)
  body           BLOB    NOT NULL,
  meta           TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS transcripts_updated ON transcripts(updated_at DESC);
`;

interface SessionRow {
  id: string;
  agent_id: string | null;
  workspace_id: string;
  title: string | null;
  model_provider: string;
  model_id: string;
  thinking_level: string | null;
  model_options: string | null;
  created_at: number;
  updated_at: number;
}

interface TranscriptRow {
  session_id: string;
  updated_at: number;
  message_count: number;
  tokens_total: number;
  cost_total: number;
  context_tokens: number;
  context_start_index: number;
  body: Uint8Array;
  meta: string | null;
}

/** What actually goes into the compressed blob. */
interface TranscriptPayload {
  messages: AgentMessage[];
  displayStartIndex?: number;
  usage?: MiaoSessionUsage;
  context?: MiaoContextState;
  projection?: AgentTranscript['projection'];
  workflow?: MiaoWorkflowStep[];
  workflowRuns?: MiaoWorkflowRun[];
  terminalError?: AgentTranscriptTerminalError;
}

/** Production injects the Host's worker codec; library consumers retain an async native fallback. */
export interface TranscriptCodec {
  encode(value: unknown): Promise<Uint8Array>;
  decode<T>(value: Uint8Array): Promise<T>;
}
const compressAsync = promisify(brotliCompress);
const decompressAsync = promisify(brotliDecompress);
const nativeCodec: TranscriptCodec = {
  encode: (value) =>
    compressAsync(Buffer.from(JSON.stringify(value)), {
      params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
    }),
  decode: async <T>(value: Uint8Array) =>
    JSON.parse((await decompressAsync(value)).toString('utf8')) as T,
};

/**
 * SQLite-backed session and transcript storage.
 *
 * The driver is injected, so this package keeps no native dependency. Rows are
 * written with `INSERT ... ON CONFLICT` so a save is idempotent and a partial
 * write cannot leave a half-updated session.
 */
export class SqliteAgentSessionStore implements AgentSessionStore {
  readonly durableTranscripts = true;
  readonly durableInputJournal = true;
  /** Serialises writes per session so concurrent turns cannot interleave. */
  private readonly writes = new Map<string, Promise<void>>();
  private readonly queuedWrites = new Map<
    string,
    { transcript: AgentTranscript; done: Promise<void> }
  >();

  private readonly cipher: AgentStorageCipher;
  private readonly display: SessionDisplayStore;
  private readonly transcriptPages: SessionTranscriptPages;

  constructor(
    private readonly db: SqliteDatabase,
    storageKey: Uint8Array,
    private readonly codec: TranscriptCodec = nativeCodec,
  ) {
    this.cipher = new AgentStorageCipher(storageKey);
    this.db.exec('PRAGMA secure_delete = ON');
    let sessionColumns: string[] = [];
    let transcriptColumns: string[] = [];
    runStorageMigrations(db, {
      scope: 'agent-sessions',
      adoptLegacy: (db) => {
        sessionColumns = legacyColumns(db, 'sessions');
        transcriptColumns = legacyColumns(db, 'transcripts');
        if (!sessionColumns.length || !transcriptColumns.length) return 0;
        if (
          !sessionColumns.includes('agent_id') ||
          !['message_count', 'meta', 'tokens_total', 'cost_total', 'context_tokens'].every((name) =>
            transcriptColumns.includes(name),
          )
        )
          return 1;
        return transcriptColumns.includes('context_start_index') ? 3 : 2;
      },
      migrations: [
        {
          version: 1,
          name: 'sessions-and-transcripts',
          up: (db) =>
            db.exec(
              SESSION_SCHEMA_DDL.replace('  agent_id        TEXT,', '').replace(
                '  context_start_index INTEGER NOT NULL DEFAULT 0,',
                '',
              ),
            ),
        },
        {
          version: 2,
          name: 'session-identities-and-legacy-layout',
          up: (db) => {
            if (!sessionColumns.includes('agent_id'))
              db.exec('ALTER TABLE sessions ADD COLUMN agent_id TEXT');
            if (transcriptColumns.includes('turns') && !transcriptColumns.includes('message_count'))
              db.exec('ALTER TABLE transcripts RENAME COLUMN turns TO message_count');
            else if (transcriptColumns.length && !transcriptColumns.includes('message_count'))
              throw new Error('Incompatible legacy transcript count');
            if (transcriptColumns.length)
              for (const [column, type] of [
                ['meta', 'TEXT'],
                ['tokens_total', 'INTEGER NOT NULL DEFAULT 0'],
                ['cost_total', 'REAL NOT NULL DEFAULT 0'],
                ['context_tokens', 'INTEGER NOT NULL DEFAULT 0'],
              ]) {
                if (!transcriptColumns.includes(column!))
                  db.exec(`ALTER TABLE transcripts ADD COLUMN ${column} ${type}`);
              }
          },
        },
        {
          version: 3,
          name: 'context-start-index',
          up: (db) => {
            if (!transcriptColumns.includes('context_start_index'))
              db.exec(
                'ALTER TABLE transcripts ADD COLUMN context_start_index INTEGER NOT NULL DEFAULT 0',
              );
          },
        },
        { version: 4, name: 'sensitive-values', up: () => this.migrateSensitiveValues() },
        {
          version: 5,
          name: 'session-journals',
          up: (db) =>
            db.exec(`CREATE TABLE IF NOT EXISTS agent_input_journals (session_id TEXT PRIMARY KEY, content TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS agent_inline_results (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, result_key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(session_id,result_key));
          CREATE TRIGGER IF NOT EXISTS agent_inline_result_delete AFTER DELETE ON sessions BEGIN DELETE FROM agent_inline_results WHERE session_id = OLD.id; END;
          CREATE TRIGGER IF NOT EXISTS agent_input_delete AFTER DELETE ON sessions BEGIN DELETE FROM agent_input_journals WHERE session_id = OLD.id; END;`),
        },
        {
          version: 6,
          name: 'session-revisions',
          up: (db) => {
            if (!legacyColumns(db, 'sessions').includes('revision'))
              db.exec('ALTER TABLE sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
            db.exec(`CREATE TRIGGER IF NOT EXISTS miao_session_revision AFTER UPDATE OF title,model_provider,model_id,thinking_level,updated_at ON sessions BEGIN UPDATE sessions SET revision=revision+1 WHERE id=NEW.id; END;
            CREATE TRIGGER IF NOT EXISTS miao_transcript_insert_revision AFTER INSERT ON transcripts BEGIN UPDATE sessions SET revision=revision+1 WHERE id=NEW.session_id; END;
            CREATE TRIGGER IF NOT EXISTS miao_transcript_update_revision AFTER UPDATE ON transcripts BEGIN UPDATE sessions SET revision=revision+1 WHERE id=NEW.session_id; END;`);
          },
        },
        {
          version: 7,
          name: 'session-model-options',
          up: (db) => {
            if (!legacyColumns(db, 'sessions').includes('model_options'))
              db.exec('ALTER TABLE sessions ADD COLUMN model_options TEXT');
          },
        },
        { version: 8, name: 'unified-input-journal', up: () => {} },
        {
          version: 9,
          name: 'transcript-page-projection',
          up: (db) => db.exec(TRANSCRIPT_PAGES_DDL),
        },
      ],
    });
    applyAgentRegistrySchema(this.db);
    this.display = new SessionDisplayStore(db, storageKey);
    this.transcriptPages = new SessionTranscriptPages(db, this.cipher, this.codec);
    this.authenticate();
  }

  async saveInlineResult(result: StoredInlineResult): Promise<StoredInlineResult> {
    const { sessionId, workspaceId } = result.document;
    const session = await this.load(sessionId);
    if (!session || session.workspaceId !== workspaceId)
      throw new Error('INLINE_RESULT_SESSION_NOT_FOUND');
    const existing = (await this.listInlineResults(sessionId)).find(
      (item) => item.key === result.key,
    );
    if (existing) {
      if (existing.requestHash !== result.requestHash)
        throw new Error('INLINE_RESULT_KEY_CONFLICT');
      return existing;
    }
    const body = this.cipher.encryptText(
      JSON.stringify(result),
      `inline-result:${sessionId}:${result.key}`,
    );
    this.db
      .prepare(
        'INSERT INTO agent_inline_results (session_id, result_key, body) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      )
      .run(sessionId, result.key, body);
    this.db.prepare('DELETE FROM agent_display_metadata WHERE session_id=?').run(sessionId);
    const saved = (await this.listInlineResults(sessionId)).find(
      (item) => item.key === result.key,
    )!;
    if (saved.requestHash !== result.requestHash) throw new Error('INLINE_RESULT_KEY_CONFLICT');
    return saved;
  }

  async listInlineResults(sessionId: string): Promise<StoredInlineResult[]> {
    const rows = this.db
      .prepare(
        'SELECT result_key, body FROM agent_inline_results WHERE session_id = ? ORDER BY rowid',
      )
      .all(sessionId) as Array<{ result_key: string; body: string }>;
    return rows.map((row) =>
      verifyInlineResult(
        JSON.parse(
          decryptStoredText(this.cipher, row.body, `inline-result:${sessionId}:${row.result_key}`),
        ),
      ),
    );
  }

  async load(id: string): Promise<MiaoAgentSession | undefined> {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | SessionRow
      | undefined;
    return row ? this.toSession(row) : undefined;
  }

  async revision(id: string): Promise<number> {
    const row = this.db.prepare('SELECT revision FROM sessions WHERE id=?').get(id) as
      | { revision: number }
      | undefined;
    if (!row) throw new Error('SESSION_NOT_FOUND');
    return row.revision;
  }
  async save(session: MiaoAgentSession): Promise<void> {
    if (session.agentId === null) throw new Error('A session must name its owning Agent.');
    const owner = this.db
      .prepare('SELECT workspace_id FROM agents WHERE id = ?')
      .get(session.agentId) as { workspace_id: string } | undefined;
    if (!owner || owner.workspace_id !== session.workspaceId) {
      throw new Error('Session Agent must exist in the same workspace.');
    }
    const title = session.title ?? null;
    const {
      providerId: _provider,
      modelId: _model,
      thinkingLevel: _thinking,
      ...modelOptions
    } = session.model;
    const options = Object.keys(modelOptions).length ? JSON.stringify(modelOptions) : undefined;
    this.db
      .prepare(`
        INSERT INTO sessions (
          id, agent_id, workspace_id, title, model_provider, model_id,
          thinking_level, model_options, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          agent_id = excluded.agent_id,
          workspace_id = excluded.workspace_id,
          title = excluded.title,
          model_provider = excluded.model_provider,
          model_id = excluded.model_id,
          thinking_level = excluded.thinking_level,
          model_options = excluded.model_options,
          updated_at = excluded.updated_at
      `)
      .run(
        session.id,
        session.agentId,
        session.workspaceId,
        title === null ? null : this.cipher.encryptText(title, sessionContext(session.id, 'title')),
        this.cipher.encryptText(
          session.model.providerId,
          sessionContext(session.id, 'model_provider'),
        ),
        this.cipher.encryptText(session.model.modelId, sessionContext(session.id, 'model_id')),
        session.model.thinkingLevel
          ? this.cipher.encryptText(
              session.model.thinkingLevel,
              sessionContext(session.id, 'thinking_level'),
            )
          : null,
        options === undefined
          ? null
          : this.cipher.encryptText(options, sessionContext(session.id, 'model_options')),
        session.createdAt,
        session.updatedAt,
      );
  }

  async updateModel(input: {
    sessionId: string;
    workspaceId: string;
    agentId: string | null;
    expectedRevision: number;
    model: MiaoAgentSession['model'];
    updatedAt: number;
  }): Promise<MiaoAgentSession> {
    const { providerId, modelId, thinkingLevel, ...modelOptions } = input.model;
    const options = Object.keys(modelOptions).length ? JSON.stringify(modelOptions) : undefined;
    const result = this.db
      .prepare(`UPDATE sessions SET model_provider=?, model_id=?, thinking_level=?, model_options=?, updated_at=?
      WHERE id=? AND workspace_id=? AND agent_id IS ? AND revision=?`)
      .run(
        this.cipher.encryptText(providerId, sessionContext(input.sessionId, 'model_provider')),
        this.cipher.encryptText(modelId, sessionContext(input.sessionId, 'model_id')),
        thinkingLevel
          ? this.cipher.encryptText(
              thinkingLevel,
              sessionContext(input.sessionId, 'thinking_level'),
            )
          : null,
        options === undefined
          ? null
          : this.cipher.encryptText(options, sessionContext(input.sessionId, 'model_options')),
        input.updatedAt,
        input.sessionId,
        input.workspaceId,
        input.agentId,
        input.expectedRevision,
      );
    if (!result.changes)
      throw Object.assign(new Error('Session identity or revision changed.'), {
        code: 'SESSION_REVISION_CONFLICT',
      });
    return (await this.load(input.sessionId))!;
  }

  async renameSession(sessionId: string, title: string): Promise<MiaoAgentSession> {
    const cleanTitle = title.trim();
    if (!cleanTitle || cleanTitle.length > 200)
      throw new Error('Session title must be 1 to 200 characters.');
    const updatedAt = Date.now();
    const result = this.db
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
      .run(
        this.cipher.encryptText(cleanTitle, sessionContext(sessionId, 'title')),
        updatedAt,
        sessionId,
      );
    if (!result.changes) throw new Error(`Session not found: ${sessionId}`);
    return (await this.load(sessionId))!;
  }

  async saveInputJournal(sessionId: string, journal: InputJournal): Promise<void> {
    if (!this.db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId))
      throw new Error('SESSION_NOT_FOUND');
    this.db
      .prepare(
        'INSERT INTO agent_input_journals VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET content=excluded.content',
      )
      .run(sessionId, this.cipher.encryptText(JSON.stringify(journal), `input-queue:${sessionId}`));
  }
  async transferInputJournals(input: AgentInputJournalTransfer): Promise<void> {
    if (input.sourceSessionId === input.targetSessionId)
      throw new Error('AGENT_INPUT_TRANSFER_INVALID');
    const savepoint = 'miao_input_transfer';
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      for (const [sessionId, expected] of [
        [input.sourceSessionId, input.expectedSourceRevision],
        [input.targetSessionId, input.expectedTargetRevision],
      ] as const) {
        if (!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId))
          throw new Error('SESSION_NOT_FOUND');
        const current = this.loadInputJournalSync(sessionId);
        if ((current?.revision ?? 0) !== expected)
          throw Object.assign(new Error('AGENT_INPUT_REVISION_CONFLICT'), {
            code: 'AGENT_INPUT_REVISION_CONFLICT',
          });
      }
      for (const [sessionId, journal] of [
        [input.sourceSessionId, input.sourceJournal],
        [input.targetSessionId, input.targetJournal],
      ] as const) {
        this.db
          .prepare(
            'INSERT INTO agent_input_journals VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET content=excluded.content',
          )
          .run(
            sessionId,
            this.cipher.encryptText(JSON.stringify(journal), `input-queue:${sessionId}`),
          );
      }
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (error) {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    }
  }
  async loadInputJournal(sessionId: string): Promise<InputJournal | undefined> {
    return this.loadInputJournalSync(sessionId);
  }
  private loadInputJournalSync(sessionId: string): InputJournal | undefined {
    const row = this.db
      .prepare('SELECT content FROM agent_input_journals WHERE session_id = ?')
      .get(sessionId) as { content: string } | undefined;
    return row
      ? (JSON.parse(
          decryptStoredText(this.cipher, row.content, `input-queue:${sessionId}`),
        ) as InputJournal)
      : undefined;
  }
  async delete(id: string): Promise<void> {
    await this.writes.get(id)?.catch(() => undefined);
    this.db.prepare('DELETE FROM agent_input_journals WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM transcripts WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  async list(): Promise<MiaoAgentSession[]> {
    const rows = this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC')
      .all() as SessionRow[];
    return rows.map((row) => this.toSession(row));
  }

  async listByAgent(agentId: string): Promise<MiaoAgentSession[]> {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE agent_id = ? ORDER BY updated_at DESC')
      .all(agentId) as SessionRow[];
    return rows.map((row) => this.toSession(row));
  }

  readConversation(sessionId: string, workspaceId: string, before?: number, revision?: string) {
    return this.display.read(sessionId, workspaceId, before, revision);
  }
  saveConversation(display: SessionDisplay, sourceAt: number): void {
    this.display.save(display, sourceAt);
  }

  saveTranscript(transcript: AgentTranscript): Promise<void> {
    // A queued checkpoint can be superseded by the latest complete session state.
    // All callers still await that durable write; the in-flight checkpoint is never altered.
    const queued = this.queuedWrites.get(transcript.sessionId);
    if (queued) {
      queued.transcript = transcript;
      return queued.done;
    }
    const previous = this.writes.get(transcript.sessionId) ?? Promise.resolve();
    const job = { transcript, done: Promise.resolve() };
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        this.queuedWrites.delete(transcript.sessionId);
        await this.writeTranscript(job.transcript);
      });
    job.done = next.finally(() => {
      if (this.writes.get(transcript.sessionId) === job.done)
        this.writes.delete(transcript.sessionId);
    });
    this.queuedWrites.set(transcript.sessionId, job);
    this.writes.set(transcript.sessionId, job.done);
    return job.done;
  }

  async loadTranscript(id: string): Promise<AgentTranscript | undefined> {
    const row = this.db.prepare('SELECT * FROM transcripts WHERE session_id = ?').get(id) as
      | TranscriptRow
      | undefined;
    if (!row) return undefined;

    const payload = await this.codec.decode<TranscriptPayload>(
      decryptStoredBytes(this.cipher, row.body, transcriptContext(id, 'body')),
    );
    return {
      sessionId: row.session_id,
      messages: payload.messages,
      contextStartIndex: Math.min(Math.max(0, row.context_start_index), payload.messages.length),
      displayStartIndex: Number.isInteger(payload.displayStartIndex)
        ? Math.min(Math.max(0, payload.displayStartIndex!), payload.messages.length)
        : 0,
      usage: payload.usage,
      context: payload.context,
      projection: payload.projection,
      workflow: payload.workflow,
      workflowRuns: payload.workflowRuns,
      terminalError: payload.terminalError,
      updatedAt: row.updated_at,
    };
  }

  readTranscriptRange(
    id: string,
    range: { from?: number; before?: number; limit: number },
  ): Promise<{ start: number; total: number; messages: AgentMessage[] } | undefined> {
    return this.transcriptPages.read(id, range);
  }

  async listTranscripts(): Promise<AgentTranscriptSummary[]> {
    const rows = this.db
      .prepare(
        'SELECT session_id, updated_at, message_count, meta, length(body) AS bytes ' +
          'FROM transcripts ORDER BY updated_at DESC',
      )
      .all() as Array<TranscriptRow & { bytes: number }>;

    return rows.map((row) => {
      const meta = row.meta
        ? (JSON.parse(
            decryptStoredText(this.cipher, row.meta, transcriptContext(row.session_id, 'meta')),
          ) as TranscriptSummaryMeta)
        : undefined;
      return {
        sessionId: row.session_id,
        updatedAt: row.updated_at,
        messageCount: row.message_count,
        storedBytes: row.bytes,
        usage: meta?.usage,
        context: meta?.context,
      };
    });
  }

  private async writeTranscript(transcript: AgentTranscript): Promise<void> {
    const payload: TranscriptPayload = {
      messages: transcript.messages,
      displayStartIndex: transcript.displayStartIndex,
      usage: transcript.usage,
      context: transcript.context,
      projection: transcript.projection,
      workflow: transcript.workflow,
      workflowRuns: transcript.workflowRuns,
      terminalError: transcript.terminalError,
    };
    const body = this.cipher.encryptBytes(
      await this.codec.encode(payload),
      transcriptContext(transcript.sessionId, 'body'),
    );
    // Small, queryable copies for the list view, so rendering a session list
    // never has to decompress a transcript.
    const meta: TranscriptSummaryMeta = {
      usage: transcript.usage,
      context: transcript.context,
    };

    this.db.exec('SAVEPOINT transcript_checkpoint');
    try {
      this.db
        .prepare(`
        INSERT INTO transcripts (
          session_id, updated_at, message_count, tokens_total, cost_total,
          context_tokens, context_start_index, body, meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          updated_at = excluded.updated_at,
          message_count = excluded.message_count,
          tokens_total = excluded.tokens_total,
          cost_total = excluded.cost_total,
          context_tokens = excluded.context_tokens,
          context_start_index = excluded.context_start_index,
          body = excluded.body,
          meta = excluded.meta
      `)
        .run(
          transcript.sessionId,
          transcript.updatedAt,
          transcript.messages.length,
          transcript.usage?.total.tokens.total ?? 0,
          transcript.usage?.total.cost.total ?? 0,
          transcript.usage?.contextTokens ?? 0,
          Math.min(
            Math.max(0, Math.floor(transcript.contextStartIndex ?? 0)),
            transcript.messages.length,
          ),
          body,
          this.cipher.encryptText(
            JSON.stringify(meta),
            transcriptContext(transcript.sessionId, 'meta'),
          ),
        );
      if (transcript.display) this.display.save(transcript.display, transcript.updatedAt);
      this.db.exec('RELEASE transcript_checkpoint');
    } catch (error) {
      this.db.exec('ROLLBACK TO transcript_checkpoint; RELEASE transcript_checkpoint');
      throw error;
    }
  }

  private toSession(row: SessionRow): MiaoAgentSession {
    const options =
      row.model_options == null
        ? {}
        : JSON.parse(
            decryptStoredText(
              this.cipher,
              row.model_options,
              sessionContext(row.id, 'model_options'),
            ),
          );
    if (!options || typeof options !== 'object' || Array.isArray(options))
      throw new Error('SESSION_MODEL_OPTIONS_INVALID');
    if (
      options.maxOutputTokens !== undefined &&
      (!Number.isSafeInteger(options.maxOutputTokens) || options.maxOutputTokens <= 0)
    )
      throw new Error('SESSION_MODEL_OUTPUT_INVALID');
    return {
      id: row.id,
      agentId: row.agent_id ?? null,
      workspaceId: row.workspace_id,
      title:
        row.title === null
          ? undefined
          : decryptStoredText(this.cipher, row.title, sessionContext(row.id, 'title')),
      model: {
        ...options,
        providerId: decryptStoredText(
          this.cipher,
          row.model_provider,
          sessionContext(row.id, 'model_provider'),
        ),
        modelId: decryptStoredText(this.cipher, row.model_id, sessionContext(row.id, 'model_id')),
        ...(row.thinking_level
          ? {
              thinkingLevel: decryptStoredText(
                this.cipher,
                row.thinking_level,
                sessionContext(row.id, 'thinking_level'),
              ) as NonNullable<MiaoAgentSession['model']['thinkingLevel']>,
            }
          : {}),
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private authenticate(): void {
    for (const row of this.db.prepare('SELECT * FROM sessions').all() as SessionRow[])
      this.toSession(row);
    for (const row of this.db
      .prepare('SELECT session_id,body,meta FROM transcripts')
      .all() as TranscriptRow[]) {
      decryptStoredBytes(this.cipher, row.body, transcriptContext(row.session_id, 'body'));
      if (row.meta !== null)
        decryptStoredText(this.cipher, row.meta, transcriptContext(row.session_id, 'meta'));
    }
  }

  /** Upgrade legacy plaintext values in place. Each store migration is atomic and resumable. */
  private migrateSensitiveValues(): void {
    const sessions = this.db
      .prepare('SELECT id, title, model_provider, model_id, thinking_level FROM sessions')
      .all() as Array<{
      id: string;
      title: string | null;
      model_provider: string;
      model_id: string;
      thinking_level: string | null;
    }>;
    const updateSession = this.db.prepare(
      `UPDATE sessions SET title = ?, model_provider = ?, model_id = ?, thinking_level = ? WHERE id = ?`,
    );
    for (const row of sessions) {
      const values = [
        encryptLegacyText(this.cipher, row.title, sessionContext(row.id, 'title')),
        encryptLegacyText(
          this.cipher,
          row.model_provider,
          sessionContext(row.id, 'model_provider'),
        ),
        encryptLegacyText(this.cipher, row.model_id, sessionContext(row.id, 'model_id')),
        encryptLegacyText(
          this.cipher,
          row.thinking_level,
          sessionContext(row.id, 'thinking_level'),
        ),
      ];
      if (
        values.some(
          (value, index) =>
            value !== [row.title, row.model_provider, row.model_id, row.thinking_level][index],
        )
      )
        updateSession.run(...values, row.id);
    }
    const transcripts = this.db
      .prepare('SELECT session_id, body, meta FROM transcripts')
      .all() as Array<{
      session_id: string;
      body: Uint8Array;
      meta: string | null;
    }>;
    const updateTranscript = this.db.prepare(
      'UPDATE transcripts SET body = ?, meta = ? WHERE session_id = ?',
    );
    for (const row of transcripts) {
      const body = this.cipher.isEncryptedBytes(row.body)
        ? (decryptStoredBytes(this.cipher, row.body, transcriptContext(row.session_id, 'body')),
          row.body)
        : this.cipher.encryptBytes(row.body, transcriptContext(row.session_id, 'body'));
      const meta =
        row.meta === null
          ? null
          : encryptLegacyText(this.cipher, row.meta, transcriptContext(row.session_id, 'meta'));
      if (body !== row.body || meta !== row.meta) updateTranscript.run(body, meta, row.session_id);
    }
  }
}

interface TranscriptSummaryMeta {
  usage?: MiaoSessionUsage;
  context?: MiaoContextState;
}

function sessionContext(id: string, field: string): string {
  return `miao:session:${id}:${field}:v1`;
}
function transcriptContext(id: string, field: string): string {
  return `miao:transcript:${id}:${field}:v1`;
}
function encryptLegacyText(
  cipher: AgentStorageCipher,
  value: string | null,
  context: string,
): string | null {
  if (value === null) return null;
  return cipher.isEncryptedText(value)
    ? (decryptStoredText(cipher, value, context), value)
    : cipher.encryptText(value, context);
}
