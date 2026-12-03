// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { LEGACY_HOST_ENVIRONMENT_LEASE_FORMAT } from '../legacy-values';

import {
  ExecutionAuthorityRefSchema,
  ExecutionBindingSchema,
  sameExecutionBinding,
  type ExecutionAuthorityRef,
  type ExecutionBinding,
} from '../execution/identity';

import { ExecutionIdentifierSchema as id, ExecutionTimeSchema } from '../execution/values';

export const HostLeaseRefSchema = z
  .object({ leaseId: id, revision: z.number().int().positive() })
  .strict();

export type HostLeaseRef = z.infer<typeof HostLeaseRefSchema>;

/** Host resources are opaque handles; Runtime never receives an OS PID, path authority or key. */
export const HostResourceHandleSchema = z
  .object({
    kind: z.enum([
      'workspace-files',
      'browser-session',
      'sandbox-process',
      'model-access',
      'durable-storage',
    ]),
    handleId: id,
  })
  .strict();

export const HOST_ENVIRONMENT_LEASE_FORMAT = 'miao.environment-lease/1' as const;
export const HostEnvironmentLeaseSchema = z
  .object({
    format: z.preprocess(
      (value) =>
        value === LEGACY_HOST_ENVIRONMENT_LEASE_FORMAT ? HOST_ENVIRONMENT_LEASE_FORMAT : value,
      z.literal(HOST_ENVIRONMENT_LEASE_FORMAT),
    ),
    binding: ExecutionBindingSchema,
    authority: ExecutionAuthorityRefSchema,
    reference: HostLeaseRefSchema,
    state: z.enum(['active', 'revoked', 'expired', 'released']),
    acquiredAt: ExecutionTimeSchema,
    expiresAt: ExecutionTimeSchema,
    resources: z.array(HostResourceHandleSchema).max(64),
  })
  .strict()
  .superRefine((lease, ctx) => {
    if (lease.expiresAt <= lease.acquiredAt || lease.expiresAt > lease.authority.expiresAt)
      ctx.addIssue({
        code: 'custom',
        path: ['expiresAt'],
        message: 'Lease must expire within its authority lifetime',
      });
    if (
      new Set(lease.resources.map((resource) => resource.kind + ':' + resource.handleId)).size !==
      lease.resources.length
    )
      ctx.addIssue({ code: 'custom', path: ['resources'], message: 'Duplicate resource handle' });
  });

export type HostEnvironmentLease = z.infer<typeof HostEnvironmentLeaseSchema>;

/** Run after looking up the current Host record; a copied wire lease is not evidence of access. */
export function assertHostLeaseUsable(
  lease: HostEnvironmentLease,
  expected: {
    binding: ExecutionBinding;
    authority: ExecutionAuthorityRef;
    environment: HostLeaseRef;
  },
  now: number,
): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('HOST_CLOCK_INVALID');
  if (!sameExecutionBinding(lease.binding, expected.binding))
    throw new Error('HOST_LEASE_BINDING_CHANGED');
  if (
    lease.reference.leaseId !== expected.environment.leaseId ||
    lease.reference.revision !== expected.environment.revision
  )
    throw new Error('HOST_LEASE_GENERATION_CHANGED');
  if (
    lease.authority.grantId !== expected.authority.grantId ||
    lease.authority.revision !== expected.authority.revision ||
    lease.authority.expiresAt !== expected.authority.expiresAt
  )
    throw new Error('HOST_GRANT_CHANGED');
  if (lease.state !== 'active') throw new Error('HOST_LEASE_UNAVAILABLE');
  if (lease.acquiredAt > now || lease.expiresAt <= now || lease.authority.expiresAt <= now)
    throw new Error('HOST_LEASE_EXPIRED');
}
