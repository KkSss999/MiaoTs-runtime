import { randomUUID } from 'node:crypto';
import { brotliCompress, brotliDecompress, constants } from 'node:zlib';
import { promisify } from 'node:util';
import type { AgentMessage } from '../core';
import type { SqliteDatabase } from '../foundation/contracts/sqlite';
import { decryptStoredBytes } from '../storage/legacy-aad';
import type { AgentStorageCipher } from '../storage/storage-cipher';
import type { TranscriptCodec } from './sqlite-session-store';

// The transcript blob remains authoritative. These encrypted pages are a disposable read projection.
export const TRANSCRIPT_PAGES_DDL = `
CREATE TABLE IF NOT EXISTS agent_transcript_page_sets (
  session_id TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  message_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_transcript_pages (
  session_id TEXT NOT NULL,
  start INTEGER NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (session_id, start)
);
CREATE TRIGGER IF NOT EXISTS miao_transcript_pages_insert AFTER INSERT ON transcripts BEGIN
  DELETE FROM agent_transcript_pages WHERE session_id=NEW.session_id;
  DELETE FROM agent_transcript_page_sets WHERE session_id=NEW.session_id;
END;
CREATE TRIGGER IF NOT EXISTS miao_transcript_pages_update AFTER UPDATE ON transcripts BEGIN
  DELETE FROM agent_transcript_pages WHERE session_id=NEW.session_id;
  DELETE FROM agent_transcript_page_sets WHERE session_id=NEW.session_id;
END;
CREATE TRIGGER IF NOT EXISTS miao_transcript_pages_delete AFTER DELETE ON transcripts BEGIN
  DELETE FROM agent_transcript_pages WHERE session_id=OLD.session_id;
  DELETE FROM agent_transcript_page_sets WHERE session_id=OLD.session_id;
END;
`;

const PAGE_SIZE = 64;
const compress = promisify(brotliCompress);
const decompress = promisify(brotliDecompress);
const context = (id: string, generation: string, start: number) =>
  `transcript:${id}:page:${generation}:${start}:v1`;

type PageSet = { generation: string; message_count: number };
type Page = { start: number; body: Uint8Array };
type RawTranscript = { body: Uint8Array; message_count: number };

export class SessionTranscriptPages {
  private readonly building = new Map<string, Promise<void>>();

  constructor(
    private readonly db: SqliteDatabase,
    private readonly cipher: AgentStorageCipher,
    private readonly codec: TranscriptCodec,
  ) {}

  async read(
    id: string,
    range: { from?: number; before?: number; limit: number },
  ): Promise<{ start: number; total: number; messages: AgentMessage[] } | undefined> {
    if (
      !Number.isSafeInteger(range.limit) ||
      range.limit < 1 ||
      (range.from !== undefined && (!Number.isSafeInteger(range.from) || range.from < 0)) ||
      (range.before !== undefined && (!Number.isSafeInteger(range.before) || range.before < 0)) ||
      (range.from !== undefined && range.before !== undefined)
    )
      throw new Error('TRANSCRIPT_RANGE_INVALID');

    let set = this.pageSet(id);
    if (!set) {
      let pending = this.building.get(id);
      if (!pending) {
        pending = this.build(id).finally(() => this.building.delete(id));
        this.building.set(id, pending);
      }
      await pending;
      set = this.pageSet(id);
      // A concurrent write or deletion invalidated the source while it was being projected.
      if (!set) return undefined;
    }

    // Read the set and its pages in one SQLite snapshot, including against other processes.
    this.db.exec('SAVEPOINT transcript_pages_read');
    let rows: Page[];
    let start: number;
    let end: number;
    let total: number;
    try {
      set = this.pageSet(id);
      if (!set) {
        this.db.exec('RELEASE transcript_pages_read');
        return undefined;
      }
      total = set.message_count;
      const upper = Math.min(range.before ?? total, total);
      start =
        range.from === undefined ? Math.max(0, upper - range.limit) : Math.min(range.from, upper);
      end = range.from === undefined ? upper : Math.min(upper, start + range.limit);
      const first = Math.floor(start / PAGE_SIZE) * PAGE_SIZE;
      rows =
        start === end
          ? []
          : (this.db
              .prepare(
                'SELECT start,body FROM agent_transcript_pages WHERE session_id=? AND start>=? AND start<? ORDER BY start',
              )
              .all(id, first, end) as Page[]);
      this.db.exec('RELEASE transcript_pages_read');
    } catch (error) {
      this.db.exec('ROLLBACK TO transcript_pages_read; RELEASE transcript_pages_read');
      throw error;
    }
    if (start === end) return { start, total, messages: [] };
    const first = Math.floor(start / PAGE_SIZE) * PAGE_SIZE;
    const expected = Math.ceil((end - first) / PAGE_SIZE);
    if (
      rows.length !== expected ||
      rows.some((row, index) => row.start !== first + index * PAGE_SIZE)
    ) {
      this.invalidate(id, set.generation);
      return undefined;
    }
    const messages: AgentMessage[] = [];
    for (const row of rows) {
      let page: AgentMessage[];
      try {
        const plain = this.cipher.decryptBytes(row.body, context(id, set.generation, row.start));
        page = JSON.parse((await decompress(plain)).toString('utf8')) as AgentMessage[];
      } catch {
        this.invalidate(id, set.generation);
        return undefined;
      }
      const length = Math.min(PAGE_SIZE, total - row.start);
      if (!Array.isArray(page) || page.length !== length) {
        this.invalidate(id, set.generation);
        return undefined;
      }
      messages.push(
        ...page.slice(Math.max(0, start - row.start), Math.min(length, end - row.start)),
      );
    }
    return { start, total, messages };
  }

  private invalidate(id: string, generation: string): void {
    this.db.exec('SAVEPOINT transcript_pages_invalidate');
    try {
      const removed = this.db
        .prepare('DELETE FROM agent_transcript_page_sets WHERE session_id=? AND generation=?')
        .run(id, generation);
      if (removed.changes)
        this.db.prepare('DELETE FROM agent_transcript_pages WHERE session_id=?').run(id);
      this.db.exec('RELEASE transcript_pages_invalidate');
    } catch (error) {
      this.db.exec('ROLLBACK TO transcript_pages_invalidate; RELEASE transcript_pages_invalidate');
      throw error;
    }
  }

  private pageSet(id: string): PageSet | undefined {
    return this.db
      .prepare(`SELECT p.generation,p.message_count FROM agent_transcript_page_sets p
        JOIN transcripts t ON t.session_id=p.session_id AND t.message_count=p.message_count
        WHERE p.session_id=?`)
      .get(id) as PageSet | undefined;
  }

  private async build(id: string): Promise<void> {
    const source = this.db
      .prepare('SELECT body,message_count FROM transcripts WHERE session_id=?')
      .get(id) as RawTranscript | undefined;
    if (!source) return;
    const payload = await this.codec.decode<{ messages: AgentMessage[] }>(
      decryptStoredBytes(this.cipher, source.body, `miao:transcript:${id}:body:v1`),
    );
    if (!Array.isArray(payload.messages) || payload.messages.length !== source.message_count)
      return;
    const generation = randomUUID();
    const pages: Page[] = [];
    for (let start = 0; start < payload.messages.length; start += PAGE_SIZE) {
      const bytes = await compress(
        Buffer.from(JSON.stringify(payload.messages.slice(start, start + PAGE_SIZE))),
        {
          params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
        },
      );
      pages.push({ start, body: this.cipher.encryptBytes(bytes, context(id, generation, start)) });
    }
    this.db.exec('SAVEPOINT transcript_pages_build');
    try {
      const current = this.db
        .prepare('SELECT body,message_count FROM transcripts WHERE session_id=?')
        .get(id) as RawTranscript | undefined;
      if (
        current &&
        current.message_count === source.message_count &&
        Buffer.from(current.body).equals(Buffer.from(source.body))
      ) {
        this.db.prepare('DELETE FROM agent_transcript_pages WHERE session_id=?').run(id);
        this.db.prepare('DELETE FROM agent_transcript_page_sets WHERE session_id=?').run(id);
        const insert = this.db.prepare('INSERT INTO agent_transcript_pages VALUES (?,?,?)');
        for (const page of pages) insert.run(id, page.start, page.body);
        this.db
          .prepare('INSERT INTO agent_transcript_page_sets VALUES (?,?,?)')
          .run(id, generation, payload.messages.length);
      }
      this.db.exec('RELEASE transcript_pages_build');
    } catch (error) {
      this.db.exec('ROLLBACK TO transcript_pages_build; RELEASE transcript_pages_build');
      throw error;
    }
  }
}
