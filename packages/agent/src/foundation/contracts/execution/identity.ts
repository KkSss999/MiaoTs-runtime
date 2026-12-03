// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { ExecutionIdentifierSchema as id, ExecutionTimeSchema } from './values';

/** Created by Harness from Host-verified identity; never taken from a model argument. */
export const ExecutionBindingSchema = z
  .object({
    workspaceId: id,
    /** Legacy persisted binding only; framework callers do not need a product identity. */
    storeId: id.nullable().optional(),
    agentId: id.nullable(),
    sessionId: id.nullable(),
    taskId: id,
    executionId: id,
  })
  .strict();

export type ExecutionBinding = z.infer<typeof ExecutionBindingSchema>;

/** Opaque lookup identity. Host verifies its owner, revision, expiry and current revocation state. */
export const ExecutionAuthorityRefSchema = z
  .object({
    grantId: id,
    revision: z.number().int().positive(),
    expiresAt: ExecutionTimeSchema,
  })
  .strict();

export type ExecutionAuthorityRef = z.infer<typeof ExecutionAuthorityRefSchema>;

export const ExecutorIdentitySchema = z
  .object({
    kind: z.literal('agent'),
    implementationId: id,
    implementationVersion: z.number().int().positive(),
  })
  .strict();

export type ExecutorIdentity = z.infer<typeof ExecutorIdentitySchema>;

/** Compare every ownership field, including nullable Session/Agent bindings. */
export function sameExecutionBinding(left: ExecutionBinding, right: ExecutionBinding): boolean {
  return (
    (left.storeId ?? null) === (right.storeId ?? null) &&
    (['workspaceId', 'agentId', 'sessionId', 'taskId', 'executionId'] as const).every(
      (key) => left[key] === right[key],
    )
  );
}
