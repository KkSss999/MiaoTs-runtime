// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

/**
 * A result whose page the model wrote: HTML, shown in a sandbox. This file is
 * the source of truth. The structured result (`inline-result.ts`) stays for reports the Host builds.
 */
const Id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);

export const INLINE_HTML_MAX_CHARS = 200_000;

export const INLINE_HTML_MAX_SOURCES = 32;

export const InlineHtmlPublishSchema = z
  .object({
    key: Id,
    kind: z.literal('html'),
    title: z.string().min(1).max(200),
    summary: z.string().max(4000),
    html: z.string().min(1).max(INLINE_HTML_MAX_CHARS),
    sources: z
      .array(
        z
          .object({
            id: Id,
            name: z.string().min(1).max(200),
            mediaType: z.enum(['application/json', 'text/plain', 'text/csv']),
            content: z.string().max(100_000),
            /** `host`: bytes the Host read from a real file or record. `model`: bytes the model wrote. */
            origin: z.enum(['host', 'model']),
          })
          .strict(),
      )
      .max(INLINE_HTML_MAX_SOURCES),
  })
  .strict();

export type InlineHtmlPublish = z.infer<typeof InlineHtmlPublishSchema>;

export interface InlineHtmlSource {
  id: string;
  name: string;
  mediaType: 'application/json' | 'text/plain' | 'text/csv';
  sha256: string;
  bytes: number;
  origin: 'host' | 'model';
}

export interface InlineHtmlDocument {
  kind: 'html';
  schemaVersion: 1;
  id: string;
  revision: 1;
  workspaceId: string;
  sessionId: string;
  createdAt: number;
  title: string;
  /** Plain text: the conversation's line for it, and what shows if the page cannot. */
  summary: string;
  html: string;
  sources: InlineHtmlSource[];
  contentHash: string;
}
