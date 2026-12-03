import { createHash, randomUUID } from 'node:crypto';
import {
  InlineHtmlPublishSchema,
  type InlineHtmlDocument,
  type InlineHtmlPublish,
} from '../foundation/contracts/agent/inline-html';
import {
  InlineResultPublishSchema,
  type InlineResultDocument,
  type InlineResultPublish,
  type InlineResultRef,
} from '../foundation/contracts/agent/inline-result';
import { type MiaoConversationMessage } from '../foundation/contracts/agent/state';

/** Either kind of archived result; a document without `kind` is the structured one. */
export type AnyInlineDocument = InlineResultDocument | InlineHtmlDocument;
export const isHtmlDocument = (document: AnyInlineDocument): document is InlineHtmlDocument =>
  'kind' in document && document.kind === 'html';
export const documentSummary = (document: AnyInlineDocument): string =>
  isHtmlDocument(document) ? document.summary : document.content.overview.summary;

export interface StoredInlineResult {
  key: string;
  requestHash: string;
  afterTranscriptIndex: number;
  document: AnyInlineDocument;
  sourceContents: Record<string, string>;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const documentHash = (document: AnyInlineDocument) =>
  isHtmlDocument(document)
    ? hash(JSON.stringify([document.title, document.summary, document.html, document.sources]))
    : hash(JSON.stringify([document.content, document.sources]));
const MAX_BYTES = 512 * 1024;
const validSourceName = (name: string) => !/[\\/\p{Cc}]/u.test(name);

/** The model's page. Store it as written; presentation must not claim it was sanitized. */
export function createInlineHtml(
  input: InlineHtmlPublish,
  scope: { workspaceId: string; sessionId: string },
  afterTranscriptIndex: number,
  now: number,
): StoredInlineResult {
  const parsed = InlineHtmlPublishSchema.parse(input);
  if (Buffer.byteLength(JSON.stringify(parsed)) > MAX_BYTES)
    throw new Error('INLINE_RESULT_TOO_LARGE');
  if (
    parsed.html.includes('\u0000') ||
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(parsed.html)
  )
    throw new Error('INLINE_RESULT_INVALID_HTML');
  if (new Set(parsed.sources.map((source) => source.id)).size !== parsed.sources.length)
    throw new Error('INLINE_RESULT_DUPLICATE_ID');
  const sourceContents: Record<string, string> = Object.create(null);
  const sources = parsed.sources.map((source) => {
    if (!validSourceName(source.name)) throw new Error('INLINE_RESULT_INVALID_SOURCE_NAME');
    if (source.mediaType === 'application/json') JSON.parse(source.content);
    sourceContents[source.id] = source.content;
    return {
      id: source.id,
      name: source.name,
      mediaType: source.mediaType,
      sha256: hash(source.content),
      bytes: Buffer.byteLength(source.content),
      origin: source.origin,
    };
  });
  const document: InlineHtmlDocument = {
    kind: 'html',
    schemaVersion: 1,
    id: `ir_${randomUUID()}`,
    revision: 1,
    ...scope,
    createdAt: now,
    title: parsed.title,
    summary: parsed.summary,
    html: parsed.html,
    sources,
    contentHash: '',
  };
  document.contentHash = documentHash(document);
  return {
    key: parsed.key,
    requestHash: hash(JSON.stringify(parsed)),
    afterTranscriptIndex,
    document,
    sourceContents,
  };
}

export function createInlineResult(
  input: InlineResultPublish,
  scope: { workspaceId: string; sessionId: string },
  afterTranscriptIndex: number,
  now: number,
): StoredInlineResult {
  const parsed = InlineResultPublishSchema.parse(input);
  if (Buffer.byteLength(JSON.stringify(parsed)) > 512 * 1024)
    throw new Error('INLINE_RESULT_TOO_LARGE');
  const unique = (ids: string[]) => new Set(ids).size === ids.length;
  if (
    !unique(parsed.sources.map((source) => source.id)) ||
    !unique(parsed.content.data.columns.map((column) => column.key)) ||
    !unique(parsed.content.data.rows.map((row) => row.id)) ||
    !unique(parsed.content.evidence.nodes.map((node) => node.id))
  )
    throw new Error('INLINE_RESULT_DUPLICATE_ID');
  const sourceIds = new Set(parsed.sources.map((source) => source.id));
  const columns = new Set(parsed.content.data.columns.map((column) => column.key));
  for (const item of [...parsed.content.data.rows, ...parsed.content.evidence.nodes]) {
    if (item.sourceIds.some((id) => !sourceIds.has(id)))
      throw new Error('INLINE_RESULT_UNKNOWN_SOURCE');
  }
  if (
    parsed.content.data.rows.some((row) => Object.keys(row.values).some((key) => !columns.has(key)))
  )
    throw new Error('INLINE_RESULT_UNKNOWN_COLUMN');
  const nodes = new Set(parsed.content.evidence.nodes.map((node) => node.id));
  if (parsed.content.evidence.edges.some((edge) => !nodes.has(edge.from) || !nodes.has(edge.to)))
    throw new Error('INLINE_RESULT_UNKNOWN_NODE');
  const sourceContents: Record<string, string> = Object.create(null);
  const sources = parsed.sources.map((source) => {
    if (!validSourceName(source.name)) throw new Error('INLINE_RESULT_INVALID_SOURCE_NAME');
    if (source.mediaType === 'application/json') JSON.parse(source.content);
    sourceContents[source.id] = source.content;
    return {
      id: source.id,
      name: source.name,
      mediaType: source.mediaType,
      sha256: hash(source.content),
      bytes: Buffer.byteLength(source.content),
    };
  });
  const document: InlineResultDocument = {
    schemaVersion: 1,
    id: `ir_${randomUUID()}`,
    revision: 1,
    title: parsed.content.title,
    ...scope,
    createdAt: now,
    content: parsed.content,
    sources,
    contentHash: '',
  };
  document.contentHash = documentHash(document);
  return {
    key: parsed.key,
    requestHash: hash(JSON.stringify(parsed)),
    afterTranscriptIndex,
    document,
    sourceContents,
  };
}

/** Authentication of bytes proves integrity, not the truth of the source's claims. */
export function verifyInlineResult(result: StoredInlineResult): StoredInlineResult {
  if (
    result.document.contentHash !== documentHash(result.document) ||
    result.document.sources.some((source) => {
      const text = result.sourceContents[source.id];
      return (
        typeof text !== 'string' ||
        hash(text) !== source.sha256 ||
        Buffer.byteLength(text) !== source.bytes
      );
    })
  )
    throw new Error('INLINE_RESULT_INTEGRITY_FAILED');
  return result;
}
export function inlineResultRef(document: AnyInlineDocument): InlineResultRef {
  return {
    id: document.id,
    revision: document.revision,
    title: document.title,
    contentHash: document.contentHash,
  };
}

/** Anchors use the uncompacted transcript, so context compaction cannot move cards. */
export function insertInlineResults(
  messages: MiaoConversationMessage[],
  results: StoredInlineResult[],
): MiaoConversationMessage[] {
  const projected = [...messages];
  for (const result of [...results].sort(
    (a, b) =>
      b.afterTranscriptIndex - a.afterTranscriptIndex ||
      b.document.createdAt - a.document.createdAt ||
      b.document.id.localeCompare(a.document.id),
  )) {
    const index = projected.findIndex(
      (message) => (message.transcriptStartIndex ?? Infinity) > result.afterTranscriptIndex,
    );
    projected.splice(index < 0 ? projected.length : index, 0, {
      role: 'notice',
      text: documentSummary(result.document),
      sentAt: result.document.createdAt,
      inlineResults: [inlineResultRef(result.document)],
    });
  }
  return projected;
}
