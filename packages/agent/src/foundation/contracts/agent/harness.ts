// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { AGENT_ERROR_CODES } from './errors';

export const HarnessBindingSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  agentId: z.string().nullable(),
  storeId: z.string().nullable(),
});

const common = {
  id: z.string().min(1),
  revision: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
};

export const HarnessFailureSchema = z
  .object({
    code: z.enum(AGENT_ERROR_CODES),
    message: z.string().trim().min(1).max(500),
  })
  .strict();

/**
 * Where a task came from.
 *
 * `rpa` was a retired handoff origin. Records written while it existed are kept —
 * history is not rewritten to make a schema pass — and are read as `owner`. New records never carry it.
 */
export const HARNESS_TASK_ORIGINS = [
  'owner',
  'delegated',
  'onboarding',
  'report_delivery',
  'host_notice',
] as const;

const LEGACY_TASK_ORIGIN: Record<string, (typeof HARNESS_TASK_ORIGINS)[number]> = { rpa: 'owner' };

export const HarnessTaskOriginSchema = z.preprocess(
  (value) =>
    typeof value === 'string' && Object.hasOwn(LEGACY_TASK_ORIGIN, value)
      ? LEGACY_TASK_ORIGIN[value]
      : value,
  z.enum(HARNESS_TASK_ORIGINS),
);

export const HarnessTaskSchema = HarnessBindingSchema.extend({
  ...common,
  kind: z.literal('task'),
  origin: HarnessTaskOriginSchema,
  title: z.string(),
  parentTaskId: z.string().nullable(),
  requestedByAgentId: z.string().nullable(),
  legacyRunId: z.string().nullable(),
  status: z.enum([
    'queued',
    'running',
    'waiting_owner',
    'waiting_children',
    'succeeded',
    'failed',
    'cancelled',
    'interrupted',
  ]),
  checkpoint: z.record(z.string(), z.unknown()).default({}),
  result: z.string().default(''),
  failure: HarnessFailureSchema.optional(),
});

export const HarnessExecutionSchema = HarnessBindingSchema.extend({
  ...common,
  kind: z.literal('execution'),
  taskId: z.string(),
  runtimeRunId: z.string(),
  attempt: z.number().int().positive(),
  status: z.enum(['running', 'waiting_owner', 'succeeded', 'failed', 'cancelled', 'interrupted']),
  failure: HarnessFailureSchema.optional(),
});

export const HarnessOwnerRequestSchema = HarnessBindingSchema.extend({
  ...common,
  kind: z.literal('owner_request'),
  taskId: z.string(),
  executionId: z.string(),
  toolCallId: z.string(),
  question: z.string(),
  questionKey: z.string().min(1).max(120).optional(),
  options: z.array(z.string()).min(1),
  status: z.enum(['pending', 'answered', 'cancelled', 'expired']),
  answer: z.string().nullable(),
  answeredAt: z.number().nullable(),
  answerChannel: z.string().nullable(),
  resumeState: z.enum(['live', 'recovery_needed', 'resuming', 'resumed', 'superseded']),
  checkpointReady: z.boolean().default(false),
  deliveryMode: z.enum(['blocking', 'nonblocking']).optional(),
}).passthrough();

export const HarnessJournalSchema = HarnessBindingSchema.extend({
  ...common,
  kind: z.literal('journal'),
  taskId: z.string().nullable(),
  executionId: z.string().nullable(),
  type: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
});

/** A retired delivery state is read as `failed`: it was not delivered, which is all a reader needs. */
export const HarnessDeliveryStatusSchema = z.preprocess(
  (value) => (value === 'cancelled' ? 'failed' : value),
  z.enum(['queued', 'sending', 'delivered', 'failed']),
);

export const HarnessDeliverySchema = HarnessBindingSchema.extend({
  ...common,
  kind: z.literal('delivery'),
  taskId: z.string().nullable(),
  reportId: z.string(),
  recipientAgentId: z.string(),
  text: z.string(),
  status: HarnessDeliveryStatusSchema,
  attempts: z.number().int().nonnegative(),
  error: z.string().nullable(),
});

export const HarnessRecordSchema = z.discriminatedUnion('kind', [
  HarnessTaskSchema,
  HarnessExecutionSchema,
  HarnessOwnerRequestSchema,
  HarnessJournalSchema,
  HarnessDeliverySchema,
]);

export type HarnessTask = z.infer<typeof HarnessTaskSchema>;

export type HarnessExecution = z.infer<typeof HarnessExecutionSchema>;

export type HarnessFailure = z.infer<typeof HarnessFailureSchema>;

export type HarnessOwnerRequest = z.infer<typeof HarnessOwnerRequestSchema>;

export type HarnessDelivery = z.infer<typeof HarnessDeliverySchema>;

export type HarnessRecord = z.infer<typeof HarnessRecordSchema>;

export type HarnessRecordKind = HarnessRecord['kind'];

export type HarnessBinding = z.infer<typeof HarnessBindingSchema>;
