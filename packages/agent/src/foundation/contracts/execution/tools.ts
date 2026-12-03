// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { AtomicStatusSchema, AtomicEffectSchema, type AtomicHostReceipt } from '../result';

import type { OfficialToolDependency } from '../official-tools';

import { OperationIdSchema } from '../operations';

import {
  ExecutionDigestSchema,
  ExecutionFailureSchema,
  ExecutionIdentifierSchema as id,
  ExecutionJsonObjectSchema,
  ExecutionPayloadSchema,
} from './values';

export const ExecutionToolVersionSchema = z
  .object({
    id,
    contractVersion: z.number().int().positive(),
    implementationVersion: z.number().int().positive(),
    resultSchemaId: id,
    resultVersion: z.number().int().positive(),
  })
  .strict() satisfies z.ZodType<OfficialToolDependency>;

/** Uses the existing AtomicEffect vocabulary; this is a wire projection, not a second effect model. */
export const ExecutionAtomicEffectSchema = AtomicEffectSchema;

export const ExecutionAtomicReceiptSchema = z
  .object({
    id,
    tool: id,
    schemaId: id,
    resultVersion: z.number().int().positive(),
    status: AtomicStatusSchema,
    effect: ExecutionAtomicEffectSchema,
    valid: z.boolean(),
    issues: z.array(z.string().max(1000)).max(100),
    dataDigest: ExecutionDigestSchema,
    businessOutcome: z.literal('unverified'),
    references: z
      .array(
        z
          .object({
            field: z.string().max(300),
            value: z.union([z.string().max(2000), z.number().finite(), z.boolean()]),
          })
          .strict(),
      )
      .max(100)
      .optional(),
  })
  .strict() satisfies z.ZodType<AtomicHostReceipt>;

/** Model adapters translate this to framework tools. It never includes a callable closure. */
export const ExecutionToolDescriptorSchema = z
  .object({
    name: id,
    description: z.string().max(16_000),
    parameters: ExecutionJsonObjectSchema,
    executionMode: z.enum(['parallel', 'sequential']).optional(),
    version: ExecutionToolVersionSchema,
  })
  .strict();

export type ExecutionToolDescriptor = z.infer<typeof ExecutionToolDescriptorSchema>;

/** Harness derives OperationContext/operationId from the verified execution and call identity. */
export const ExecutionToolCallSchema = z
  .object({
    callId: id,
    tool: id,
    input: ExecutionJsonObjectSchema,
    version: ExecutionToolVersionSchema,
  })
  .strict();

export type ExecutionToolCall = z.infer<typeof ExecutionToolCallSchema>;

export const ExecutionToolOutcomeSchema = z
  .object({
    callId: id,
    operationId: OperationIdSchema,
    ok: z.boolean(),
    payload: ExecutionPayloadSchema.nullable(),
    receipt: ExecutionAtomicReceiptSchema.nullable(),
    failure: ExecutionFailureSchema.nullable(),
  })
  .strict()
  .superRefine((outcome, ctx) => {
    if ((outcome.ok && outcome.failure !== null) || (!outcome.ok && outcome.failure === null))
      ctx.addIssue({
        code: 'custom',
        path: ['failure'],
        message: 'Call completion and failure disagree',
      });
  });

export type ExecutionToolOutcome = z.infer<typeof ExecutionToolOutcomeSchema>;

/** An operation requiring read-only reconciliation. No replay authorization exists in this type. */
export const ExecutionPendingOperationSchema = z
  .object({
    operationId: OperationIdSchema,
    callId: id,
    tool: id,
    effect: z.literal('unknown'),
    evidence: z.array(ExecutionPayloadSchema).max(32),
  })
  .strict();

export type ExecutionPendingOperation = z.infer<typeof ExecutionPendingOperationSchema>;
