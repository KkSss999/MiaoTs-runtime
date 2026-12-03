// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { HarnessExecutionSchema } from '../agent/harness';

import { HostLeaseRefSchema } from '../host/environment';
import {
  LEGACY_EXECUTION_CHECKPOINT_FORMAT,
  LEGACY_EXECUTION_SPEC_FORMAT,
  LEGACY_EXECUTOR_EVENT_FORMAT,
} from '../legacy-values';

import {
  ExecutionAuthorityRefSchema,
  ExecutionBindingSchema,
  ExecutorIdentitySchema,
  sameExecutionBinding,
} from './identity';

import {
  ExecutionDigestSchema as hash,
  ExecutionFailureSchema,
  ExecutionIdentifierSchema as id,
  ExecutionResourceRefSchema as ref,
  ExecutionTimeSchema,
  ExecutionJsonSchema,
} from './values';

import { ExecutionPendingOperationSchema } from './tools';

export const EXECUTION_SPEC_FORMAT = 'miao.execution/1' as const;
export const EXECUTION_CHECKPOINT_FORMAT = 'miao.execution-checkpoint/1' as const;
export const EXECUTOR_EVENT_FORMAT = 'miao.executor-event/1' as const;
const wireFormat = <T extends string>(current: T, legacy: string) =>
  z.preprocess((value) => (value === legacy ? current : value), z.literal(current));

export const ExecutionTerminalStatusSchema = HarnessExecutionSchema.shape.status.extract([
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
]);

export const ExecutionSpecSchema = z
  .object({
    format: wireFormat(EXECUTION_SPEC_FORMAT, LEGACY_EXECUTION_SPEC_FORMAT),
    binding: ExecutionBindingSchema,
    executor: ExecutorIdentitySchema,
    /** Harness hash of immutable definition/input/context/executor; excludes renewable grant/lease. */
    definitionRevision: hash,
    authority: ExecutionAuthorityRefSchema,
    environment: HostLeaseRefSchema,
    input: z.object({ kind: z.literal('agent'), reference: ref }).strict(),
    context: ref,
    limits: z
      .object({
        deadline: ExecutionTimeSchema.optional(),
        maxToolCalls: z.number().int().nonnegative().optional(),
        maxModelCalls: z.number().int().nonnegative().optional(),
        maxCostUsd: z.number().finite().nonnegative().optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.executor.kind !== spec.input.kind)
      ctx.addIssue({
        code: 'custom',
        path: ['input', 'kind'],
        message: 'Input codec differs from the selected executor',
      });
    if (spec.executor.kind === 'agent' && (!spec.binding.agentId || !spec.binding.sessionId))
      ctx.addIssue({
        code: 'custom',
        path: ['binding'],
        message: 'Agent execution requires a real Agent and Session binding',
      });
    if (spec.limits.deadline !== undefined && spec.limits.deadline > spec.authority.expiresAt)
      ctx.addIssue({
        code: 'custom',
        path: ['limits', 'deadline'],
        message: 'Execution deadline exceeds the grant lifetime',
      });
  });

export type ExecutionSpec = z.infer<typeof ExecutionSpecSchema>;

export const ExecutorCheckpointSchema = z
  .object({
    format: wireFormat(EXECUTION_CHECKPOINT_FORMAT, LEGACY_EXECUTION_CHECKPOINT_FORMAT),
    binding: ExecutionBindingSchema,
    executor: ExecutorIdentitySchema,
    definitionRevision: hash,
    revision: z.number().int().positive(),
    checkpointVersion: z.number().int().positive(),
    createdAt: ExecutionTimeSchema,
    context: ref,
    state: ref,
    pendingOperations: z.array(ExecutionPendingOperationSchema).max(256),
  })
  .strict();

export type ExecutorCheckpoint = z.infer<typeof ExecutorCheckpointSchema>;

/** Structural compatibility only; Host still resolves and verifies every referenced byte/grant. */
export function assertExecutionResumeCompatible(
  spec: ExecutionSpec,
  checkpoint: ExecutorCheckpoint,
): void {
  if (!sameExecutionBinding(spec.binding, checkpoint.binding))
    throw new Error('EXECUTION_CHECKPOINT_BINDING_CHANGED');
  if (
    spec.executor.kind !== checkpoint.executor.kind ||
    spec.executor.implementationId !== checkpoint.executor.implementationId ||
    spec.executor.implementationVersion !== checkpoint.executor.implementationVersion
  )
    throw new Error('EXECUTION_CHECKPOINT_EXECUTOR_CHANGED');
  if (spec.definitionRevision !== checkpoint.definitionRevision)
    throw new Error('EXECUTION_CHECKPOINT_DEFINITION_CHANGED');
  const left = spec.context,
    right = checkpoint.context;
  if (
    left.resource !== right.resource ||
    left.version.versionId !== right.version.versionId ||
    left.version.contentHash !== right.version.contentHash ||
    left.bytes !== right.bytes ||
    left.contentType !== right.contentType
  )
    throw new Error('EXECUTION_CHECKPOINT_CONTEXT_CHANGED');
}

/** A checkpoint can be handed to a new attempt only inside the same task and authority scope. */
export function assertExecutionHandoffCompatible(
  spec: ExecutionSpec,
  checkpoint: ExecutorCheckpoint,
): void {
  const { binding: next } = spec;
  const { binding: previous } = checkpoint;
  if (
    previous.executionId === next.executionId ||
    previous.taskId !== next.taskId ||
    previous.workspaceId !== next.workspaceId ||
    (previous.storeId ?? null) !== (next.storeId ?? null) ||
    previous.agentId !== next.agentId ||
    previous.sessionId !== next.sessionId
  )
    throw new Error('EXECUTION_CHECKPOINT_BINDING_CHANGED');
  if (
    spec.executor.kind !== checkpoint.executor.kind ||
    spec.executor.implementationId !== checkpoint.executor.implementationId ||
    spec.executor.implementationVersion !== checkpoint.executor.implementationVersion
  )
    throw new Error('EXECUTION_CHECKPOINT_EXECUTOR_CHANGED');
  if (spec.definitionRevision !== checkpoint.definitionRevision)
    throw new Error('EXECUTION_CHECKPOINT_DEFINITION_CHANGED');
  const left = spec.context,
    right = checkpoint.context;
  if (
    left.resource !== right.resource ||
    left.version.versionId !== right.version.versionId ||
    left.version.contentHash !== right.version.contentHash ||
    left.bytes !== right.bytes ||
    left.contentType !== right.contentType
  )
    throw new Error('EXECUTION_CHECKPOINT_CONTEXT_CHANGED');
}

const eventBase = {
  format: wireFormat(EXECUTOR_EVENT_FORMAT, LEGACY_EXECUTOR_EVENT_FORMAT),
  eventId: id,
  binding: ExecutionBindingSchema,
  definitionRevision: hash,
  sequence: z.number().int().nonnegative(),
  at: ExecutionTimeSchema,
};

export const ExecutorEventSchema = z
  .discriminatedUnion('type', [
    z.object({ ...eventBase, type: z.literal('started') }).strict(),
    z
      .object({
        ...eventBase,
        type: z.literal('output'),
        channel: z.enum(['assistant', 'reasoning', 'progress']),
        text: z.string().max(32_000),
      })
      .strict(),
    /** Versioned executor activity; the application owns its UI projection. */
    z
      .object({
        ...eventBase,
        type: z.literal('activity'),
        schemaId: id,
        schemaVersion: z.number().int().positive(),
        value: ExecutionJsonSchema,
      })
      .strict(),
    z.object({ ...eventBase, type: z.literal('checkpoint'), reference: ref }).strict(),
    z
      .object({
        ...eventBase,
        type: z.literal('waiting'),
        reason: z.enum(['owner', 'children', 'handoff', 'effect_unknown']),
        requestId: id,
        pendingOperations: z.array(ExecutionPendingOperationSchema).max(256),
      })
      .strict(),
    z
      .object({
        ...eventBase,
        type: z.literal('stopped'),
        status: ExecutionTerminalStatusSchema,
        result: ref.nullable(),
        failure: ExecutionFailureSchema.nullable(),
        pendingOperations: z.array(ExecutionPendingOperationSchema).max(256),
      })
      .strict(),
  ])
  .superRefine((event, ctx) => {
    if (
      event.type === 'waiting' &&
      event.reason === 'effect_unknown' &&
      event.pendingOperations.length === 0
    )
      ctx.addIssue({
        code: 'custom',
        path: ['pendingOperations'],
        message: 'Unknown-effect wait needs operation evidence',
      });
    if (event.type === 'stopped') {
      if (
        event.status === 'succeeded' &&
        (event.failure !== null || event.pendingOperations.length > 0)
      )
        ctx.addIssue({
          code: 'custom',
          path: ['status'],
          message: 'Successful execution cannot hide a failure or unknown operation',
        });
      if (event.status === 'failed' && event.failure === null)
        ctx.addIssue({
          code: 'custom',
          path: ['failure'],
          message: 'Failed execution needs a safe failure code',
        });
    }
  });

export type ExecutorEvent = z.infer<typeof ExecutorEventSchema>;

/** Harness also authenticates the producer generation and persists sequence/event-id deduplication. */
export function assertExecutionEventCompatible(spec: ExecutionSpec, event: ExecutorEvent): void {
  if (!sameExecutionBinding(spec.binding, event.binding))
    throw new Error('EXECUTION_EVENT_BINDING_CHANGED');
  if (spec.definitionRevision !== event.definitionRevision)
    throw new Error('EXECUTION_EVENT_DEFINITION_CHANGED');
}

export const ExecutionInputSchema = z
  .object({
    inputId: id,
    mode: z.enum(['follow-up', 'steer', 'interrupt']),
    reference: ref,
  })
  .strict();

export type ExecutionInput = z.infer<typeof ExecutionInputSchema>;
