// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { LEGACY_PREPARED_EXECUTION_CONTEXT_FORMAT } from '../legacy-values';
import {
  ExecutionIdentifierSchema as id,
  ExecutionResourceRefSchema,
  ExecutionTimeSchema,
} from './values';

import { ExecutionBindingSchema } from './identity';

/** Content classification is selected by the trusted preparation policy, not source frontmatter. */
export const ExecutionContextSourceSchema = z
  .object({
    id,
    kind: z.enum([
      'instruction',
      'skill',
      'memory',
      'knowledge',
      'observation',
      'business',
      'conversation',
      'result',
    ]),
    trust: z.enum([
      'owner-instruction',
      'application-instruction',
      'reference',
      'untrusted-content',
    ]),
    reference: ExecutionResourceRefSchema,
    adoptionId: id.nullable(),
  })
  .strict()
  .superRefine((source, ctx) => {
    const instruction =
      source.trust === 'owner-instruction' || source.trust === 'application-instruction';
    if (instruction && source.kind !== 'instruction' && source.kind !== 'skill')
      ctx.addIssue({
        code: 'custom',
        path: ['trust'],
        message: 'Reference content cannot grant execution instructions',
      });
    if (source.kind === 'skill' && instruction && source.adoptionId === null)
      ctx.addIssue({
        code: 'custom',
        path: ['adoptionId'],
        message: 'An instructional Skill needs a recorded adoption',
      });
  });

export const ExecutionContextBudgetSchema = z
  .object({
    contextWindowTokens: z.number().int().positive(),
    maxInputTokens: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    reserveTokens: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((budget, ctx) => {
    if (budget.maxInputTokens + budget.maxOutputTokens > budget.contextWindowTokens)
      ctx.addIssue({
        code: 'custom',
        message: 'Input and output exceed the verified model context window',
      });
    if (budget.reserveTokens > budget.maxInputTokens)
      ctx.addIssue({
        code: 'custom',
        path: ['reserveTokens'],
        message: 'Reserve exceeds the input budget',
      });
  });

export type ExecutionContextBudget = z.infer<typeof ExecutionContextBudgetSchema>;

/** Persist before dispatch; later reads/Skill adoptions create linked revisions, not replacements. */
export const PREPARED_EXECUTION_CONTEXT_FORMAT = 'miao.execution-context/1' as const;
export const PreparedExecutionContextSchema = z
  .object({
    format: z.preprocess(
      (value) =>
        value === LEGACY_PREPARED_EXECUTION_CONTEXT_FORMAT
          ? PREPARED_EXECUTION_CONTEXT_FORMAT
          : value,
      z.literal(PREPARED_EXECUTION_CONTEXT_FORMAT),
    ),
    binding: ExecutionBindingSchema,
    preparedAt: ExecutionTimeSchema,
    sources: z.array(ExecutionContextSourceSchema).max(512),
    model: z
      .object({
        id,
        configuration: ExecutionResourceRefSchema,
        budget: ExecutionContextBudgetSchema,
      })
      .strict()
      .nullable(),
    snapshot: ExecutionResourceRefSchema,
  })
  .strict()
  .superRefine((context, ctx) => {
    if (new Set(context.sources.map((source) => source.id)).size !== context.sources.length)
      ctx.addIssue({
        code: 'custom',
        path: ['sources'],
        message: 'Duplicate context source identity',
      });
  });

export type PreparedExecutionContext = z.infer<typeof PreparedExecutionContextSchema>;
