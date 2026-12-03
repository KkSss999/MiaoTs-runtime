// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { VersionRefSchema } from './changes';

import { TEMP_RESULT_LIMITS } from './result-resource';

const ResourceSchema = z.string().min(1).max(2048);

const CursorSchema = z.string().min(1).max(1000);

export const ReadRangeSchema = z
  .object({
    unit: z.enum(['lines', 'bytes']),
    /** 1-based for lines, 0-based for bytes. */
    offset: z.number().int().min(0),
    limit: z.number().int().min(1).max(TEMP_RESULT_LIMITS.maxPageBytes).optional(),
  })
  .strict();

export const ResourceSearchQuerySchema = z
  .object({
    text: z.string().min(1).max(500),
    caseSensitive: z.boolean().default(false),
    maxResults: z.number().int().min(1).max(500).default(100),
  })
  .strict();

export const FileReadOperationSchema = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('read'),
      resource: ResourceSchema,
      /** Read only if the current version still matches; a mismatch is a conflict, not a reread. */
      version: VersionRefSchema.optional(),
      range: ReadRangeSchema.optional(),
      /** Byte budget for one local resource page. */
      maxBytes: z.number().int().min(1).max(TEMP_RESULT_LIMITS.maxPageBytes).optional(),
      /** @deprecated Byte budget alias retained for older callers; use maxBytes. */
      maxChars: z.number().int().min(1).max(TEMP_RESULT_LIMITS.maxPageBytes).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('list'),
      resource: ResourceSchema,
      cursor: CursorSchema.optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('search'),
      resource: ResourceSchema,
      query: ResourceSearchQuerySchema,
      cursor: CursorSchema.optional(),
      limit: z.number().int().min(1).max(500).optional(),
    })
    .strict(),
  z.object({ op: z.literal('describe'), resource: ResourceSchema }).strict(),
]);

export const ContentInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('text'),
      text: z.string().max(8_000_000),
      encoding: z.literal('utf-8').default('utf-8'),
      /** `preserve` keeps the bytes as given; `lf` normalises line endings before writing. */
      newline: z.enum(['preserve', 'lf']).default('preserve'),
    })
    .strict(),
  z.object({ kind: z.literal('bytes'), base64: z.string().max(12_000_000) }).strict(),
]);

/**
 * A text patch matches exactly: every edit must match its expected number of times, and the whole
 * patch is validated before anything is written. There is no fuzzy correction.
 */
export const TextPatchSchema = z
  .object({
    kind: z.literal('text'),
    edits: z
      .array(
        z
          .object({
            find: z.string().min(1).max(20_000),
            replace: z.string().max(200_000),
            expected: z.number().int().min(1).max(1000).default(1),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

export const FieldPatchSchema = z
  .object({
    kind: z.literal('fields'),
    set: z.record(z.string(), z.unknown()).default({}),
    unset: z.array(z.string().min(1).max(200)).max(100).default([]),
  })
  .strict();

export const TypedPatchSchema = z.discriminatedUnion('kind', [TextPatchSchema, FieldPatchSchema]);

export const FileWriteOperationSchema = z.discriminatedUnion('op', [
  z
    .object({ op: z.literal('create'), resource: ResourceSchema, content: ContentInputSchema })
    .strict(),
  z
    .object({
      op: z.literal('replace'),
      resource: ResourceSchema,
      base: VersionRefSchema,
      content: ContentInputSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal('patch'),
      resource: ResourceSchema,
      base: VersionRefSchema,
      patch: TypedPatchSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal('move'),
      resource: ResourceSchema,
      base: VersionRefSchema,
      destination: ResourceSchema,
    })
    .strict(),
  z.object({ op: z.literal('delete'), resource: ResourceSchema, base: VersionRefSchema }).strict(),
  z
    .object({
      op: z.literal('restore'),
      resource: ResourceSchema,
      base: VersionRefSchema,
      recycleId: z.string().min(1).max(200),
    })
    .strict(),
]);
