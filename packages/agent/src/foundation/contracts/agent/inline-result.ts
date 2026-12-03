// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

const Id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);

const Text = z.string().max(4000);

const Cell = z.union([z.string().max(4000), z.number().finite(), z.boolean(), z.null()]);

const SourceIds = z.array(Id).max(32);

/** Data only. No HTML, scripts, paths or arbitrary renderer options. */
export const InlineResultContentSchema = z
  .object({
    title: z.string().min(1).max(200),
    overview: z
      .object({
        summary: Text,
        definitions: z
          .array(z.object({ term: z.string().max(100), description: Text }).strict())
          .max(32),
        assumptions: z.array(Text).max(32),
        limitations: z.array(Text).max(32),
      })
      .strict(),
    data: z
      .object({
        columns: z
          .array(
            z
              .object({
                key: Id,
                label: z.string().max(100),
                unit: z.string().max(32).optional(),
                type: z.enum(['number', 'text']).optional(),
                nullLabel: z.string().max(16).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(32),
        rows: z
          .array(
            z.object({ id: Id, values: z.record(z.string(), Cell), sourceIds: SourceIds }).strict(),
          )
          .max(1000),
      })
      .strict(),
    evidence: z
      .object({
        nodes: z
          .array(
            z
              .object({
                id: Id,
                label: Text,
                kind: z.enum(['observation', 'calculation', 'interpretation', 'limitation']),
                sourceIds: SourceIds,
              })
              .strict(),
          )
          .max(100),
        edges: z.array(z.object({ from: Id, to: Id }).strict()).max(200),
      })
      .strict(),
  })
  .strict();

export const InlineResultPublishSchema = z
  .object({
    key: Id,
    content: InlineResultContentSchema,
    sources: z
      .array(
        z
          .object({
            id: Id,
            name: z.string().min(1).max(200),
            mediaType: z.enum(['application/json', 'text/plain', 'text/csv']),
            content: z.string().max(100_000),
          })
          .strict(),
      )
      .max(32),
  })
  .strict();

export type InlineResultPublish = z.infer<typeof InlineResultPublishSchema>;

export type InlineResultContent = z.infer<typeof InlineResultContentSchema>;

export interface InlineResultRef {
  id: string;
  revision: 1;
  title: string;
  contentHash: string;
}

export interface InlineResultSource {
  id: string;
  name: string;
  mediaType: InlineResultPublish['sources'][number]['mediaType'];
  sha256: string;
  bytes: number;
}

export interface InlineResultDocument extends InlineResultRef {
  schemaVersion: 1;
  workspaceId: string;
  sessionId: string;
  createdAt: number;
  content: InlineResultContent;
  sources: InlineResultSource[];
}
