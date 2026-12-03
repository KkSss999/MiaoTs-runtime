import { decryptStoredText } from '../storage/legacy-aad';
import { baselineSpec, runStorageMigrations } from '../foundation/storage/index';
import { randomUUID } from 'node:crypto';
import type {
  MiaoAgentSession,
  MiaoAgentState,
  MiaoConversationMessage,
  MiaoConversationPage,
  SqliteDatabase,
} from '../foundation/contracts/index';
import { AgentStorageCipher } from '../storage/storage-cipher';

const PAGE_SIZE = 24;
export interface SessionDisplay {
  session: MiaoAgentSession;
  state: MiaoAgentState;
  messages: MiaoConversationMessage[];
}
/** Disposable read model, never the provider context or an alternative source of execution truth. */
export class SessionDisplayStore {
  private readonly cipher: AgentStorageCipher;
  constructor(
    private readonly db: SqliteDatabase,
    key: Uint8Array,
    initialize = true,
  ) {
    this.cipher = new AgentStorageCipher(key);
    if (initialize)
      runStorageMigrations(
        db,
        baselineSpec(
          'session-display',
          `CREATE TABLE IF NOT EXISTS agent_display_metadata (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      source_at INTEGER NOT NULL, revision TEXT NOT NULL, total INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_display_pages (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      start INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(session_id,start));`,
          {
            agent_display_metadata: ['session_id', 'source_at', 'revision', 'total', 'body'],
            agent_display_pages: ['session_id', 'start', 'body'],
          },
        ),
      );
  }
  session(id: string, workspaceId: string): MiaoAgentSession | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id=? AND workspace_id=?')
      .get(id, workspaceId) as Record<string, any> | undefined;
    if (!row) return null;
    const text = (field: string) =>
      row[field] === null
        ? undefined
        : decryptStoredText(this.cipher, row[field], `miao:session:${id}:${field}:v1`);
    return {
      id,
      workspaceId,
      agentId: row.agent_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      title: text('title'),
      model: {
        providerId: text('model_provider')!,
        modelId: text('model_id')!,
        thinkingLevel: text('thinking_level') as any,
      },
    };
  }
  managerSession(
    workspaceId: string,
    excluded: ReadonlySet<string>,
    eligible?: ReadonlySet<string>,
  ): MiaoAgentSession | null {
    const rows = this.db
      .prepare(`SELECT s.id FROM sessions s JOIN agents a ON a.id=s.agent_id
      WHERE s.workspace_id=? AND a.workspace_id=s.workspace_id AND a.kind='manager' AND a.status='active'
      ORDER BY s.updated_at DESC, s.id`)
      .all(workspaceId) as Array<{ id: string }>;
    const row = rows.find((row) => !excluded.has(row.id) && (!eligible || eligible.has(row.id)));
    return row ? this.session(row.id, workspaceId) : null;
  }
  save(display: SessionDisplay, sourceAt: number): void {
    const id = display.session.id,
      revision = randomUUID(),
      total = display.messages.length;
    this.db.exec('SAVEPOINT session_display');
    try {
      const previous = this.db
        .prepare('SELECT revision FROM agent_display_metadata WHERE session_id=?')
        .get(id) as { revision: string } | undefined;
      const pages = this.db
        .prepare('SELECT start,body FROM agent_display_pages WHERE session_id=? ORDER BY start')
        .all(id) as Array<{ start: number; body: string }>;
      const existing = new Map<number, string>();
      let rebuild = !previous;
      if (previous)
        for (const page of pages) {
          try {
            existing.set(
              page.start,
              decryptStoredText(this.cipher, page.body, `display:${id}:page:${page.start}:v1`),
            );
          } catch {
            decryptStoredText(
              this.cipher,
              page.body,
              `display:${id}:${previous.revision}:${page.start}`,
            );
            rebuild = true;
          }
        }
      if (rebuild) {
        this.db.prepare('DELETE FROM agent_display_pages WHERE session_id=?').run(id);
        existing.clear();
      } else
        this.db
          .prepare('DELETE FROM agent_display_pages WHERE session_id=? AND start>=?')
          .run(id, total);
      for (let start = 0; start < total; start += PAGE_SIZE) {
        const chunk = JSON.stringify(display.messages.slice(start, start + PAGE_SIZE));
        if (existing.get(start) === chunk) continue;
        const body = this.cipher.encryptText(chunk, `display:${id}:page:${start}:v1`);
        this.db
          .prepare(
            'INSERT INTO agent_display_pages VALUES (?,?,?) ON CONFLICT(session_id,start) DO UPDATE SET body=excluded.body',
          )
          .run(id, start, body);
      }
      const body = this.cipher.encryptText(
        JSON.stringify({ session: display.session, state: display.state }),
        `display:${id}:metadata`,
      );
      this.db
        .prepare(`INSERT INTO agent_display_metadata VALUES (?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
        source_at=excluded.source_at,revision=excluded.revision,total=excluded.total,body=excluded.body`)
        .run(id, sourceAt, revision, total, body);
      this.db.exec('RELEASE session_display');
    } catch (error) {
      this.db.exec('ROLLBACK TO session_display; RELEASE session_display');
      throw error;
    }
  }
  read(
    id: string,
    workspaceId: string,
    before?: number,
    revision?: string,
  ): MiaoConversationPage | null {
    this.db.exec('SAVEPOINT read_display');
    try {
      const page = this.readPage(id, workspaceId, before, revision);
      this.db.exec('RELEASE read_display');
      return page;
    } catch (error) {
      this.db.exec('ROLLBACK TO read_display; RELEASE read_display');
      throw error;
    }
  }
  private readPage(
    id: string,
    workspaceId: string,
    before?: number,
    revision?: string,
  ): MiaoConversationPage | null {
    const session = this.session(id, workspaceId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    let row: { source_at: number; revision: string; total: number; body: string } | undefined;
    try {
      row = this.db
        .prepare(`SELECT m.* FROM agent_display_metadata m JOIN sessions s ON s.id=m.session_id LEFT JOIN transcripts t ON t.session_id=m.session_id
      WHERE m.session_id=? AND COALESCE(t.updated_at,s.updated_at)=m.source_at`)
        .get(id) as typeof row;
    } catch {
      return null;
    } // An install upgrading from the provider-transcript-only schema.
    if (!row) return null;
    if (revision && revision !== row.revision) throw new Error('STALE_CONVERSATION_PAGE');
    const meta = JSON.parse(
      decryptStoredText(this.cipher, row.body, `display:${id}:metadata`),
    ) as Omit<SessionDisplay, 'messages'>;
    if (meta.session.id !== id || meta.session.workspaceId !== workspaceId)
      throw new Error('DISPLAY_SCOPE_MISMATCH');
    // Disk chunks stay small; display pagination follows user turns, not tool chatter.
    // Also works with existing 24-message chunks without rebuilding saved displays.
    const chunks: MiaoConversationMessage[][] = [];
    let cursor = before ?? row.total + 1;
    let start = 0;
    let userCount = 0;
    while (true) {
      const page = this.db
        .prepare(
          'SELECT start,body FROM agent_display_pages WHERE session_id=? AND start<? ORDER BY start DESC LIMIT 1',
        )
        .get(id, cursor) as { start: number; body: string } | undefined;
      if (!page) break;
      let chunk: MiaoConversationMessage[];
      try {
        chunk = JSON.parse(
          decryptStoredText(this.cipher, page.body, `display:${id}:page:${page.start}:v1`),
        ) as MiaoConversationMessage[];
      } catch {
        chunk = JSON.parse(
          decryptStoredText(this.cipher, page.body, `display:${id}:${row.revision}:${page.start}`),
        ) as MiaoConversationMessage[];
      }
      const available =
        before === undefined ? chunk : chunk.slice(0, Math.max(0, before - page.start));
      chunks.push(available);
      start = page.start;
      userCount += available.filter((message) => message.role === 'user').length;
      if (userCount > 25 || start === 0) break;
      cursor = start;
    }
    const messages = chunks.reverse().flat();
    if (userCount > 25) {
      let remaining = 25;
      for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index]?.role === 'user' && --remaining === 0) {
          start += index;
          messages.splice(0, index);
          break;
        }
      }
    }
    return { ...meta, session, revision: row.revision, total: row.total, start, messages };
  }
}
