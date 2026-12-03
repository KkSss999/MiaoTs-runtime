// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { ReadResult } from '../operations';

import type { ExecutionBinding, ExecutorIdentity } from './identity';

import type { ExecutionContextBudget, PreparedExecutionContext } from './context';

import type { ExecutionInput, ExecutionSpec, ExecutorCheckpoint, ExecutorEvent } from './protocol';

import type {
  ExecutionPendingOperation,
  ExecutionToolCall,
  ExecutionToolDescriptor,
  ExecutionToolOutcome,
} from './tools';

import type { ExecutionJson, ExecutionPayload, ExecutionResourceRef } from './values';

export interface ExecutionToolPort {
  /** Descriptors come from the bound active catalog. Historical decoders are never offered. */
  list(signal: AbortSignal): Promise<readonly ExecutionToolDescriptor[]>;
  call(request: ExecutionToolCall, signal: AbortSignal): Promise<ExecutionToolOutcome>;
  /** Read-only ledger/effect check. It must not dispatch the original operation again. */
  check(operationId: string, signal: AbortSignal): Promise<ReadResult<ExecutionToolOutcome>>;
}

export interface ExecutionResourcePort {
  read(reference: ExecutionResourceRef, signal: AbortSignal): Promise<ReadResult<ExecutionJson>>;
  /** Harness writes immutable, private, ownership-bound artifacts and applies retention/quotas. */
  save(
    request: {
      callId: string;
      purpose: 'checkpoint' | 'result' | 'context' | 'model-input' | 'model-output';
      contentType: string;
      schemaId: string;
      schemaVersion: number;
      value: ExecutionJson;
    },
    signal: AbortSignal,
  ): Promise<ExecutionResourceRef>;
}

export interface ExecutionContextPort {
  current(signal: AbortSignal): Promise<PreparedExecutionContext>;
  /** Selection/permissions and source classification remain in Harness. */
  extend(
    request: { callId: string; sources: readonly ExecutionResourceRef[]; reason: string },
    signal: AbortSignal,
  ): Promise<PreparedExecutionContext>;
  compact(
    request: { callId: string; history: ExecutionResourceRef; budget: ExecutionContextBudget },
    signal: AbortSignal,
  ): Promise<ExecutionResourceRef>;
}

export interface ExecutionModelPort {
  /** Model-system owns the versioned canonical message codec, independent of vendor SDKs. */
  stream(
    request: { callId: string; input: ExecutionResourceRef },
    onChunk: (chunk: ExecutionPayload) => Promise<void>,
    signal: AbortSignal,
  ): Promise<ExecutionResourceRef>;
}

export interface ExecutionOwnerRequestPort {
  /** The trusted application resolves any domain-specific authorization payload reference. */
  create(
    request: {
      callId: string;
      question: string;
      options: readonly string[];
      applicationRequest?: ExecutionResourceRef;
    },
    signal: AbortSignal,
  ): Promise<{ requestId: string }>;
  wait(
    requestId: string,
    signal: AbortSignal,
  ): Promise<{
    requestId: string;
    state: 'answered' | 'cancelled' | 'expired';
    answer: string | null;
  }>;
}

/** In-process capabilities only. Transport adapters reconstruct these after validating wire data. */
export interface HarnessExecutionContext {
  readonly binding: ExecutionBinding;
  readonly signal: AbortSignal;
  readonly tools: ExecutionToolPort;
  readonly resources: ExecutionResourcePort;
  readonly context: ExecutionContextPort;
  readonly model: ExecutionModelPort | null;
  readonly ownerRequests: ExecutionOwnerRequestPort;
}

export interface ExecutorHandle {
  readonly binding: ExecutionBinding;
  /** Acknowledgement only; acceptance is not execution completion or durable delivery. */
  input(request: ExecutionInput, signal: AbortSignal): Promise<{ accepted: boolean }>;
  /** Requested/stopped concerns dispatch, never rollback. Pending effects remain explicit. */
  cancel(signal: AbortSignal): Promise<{
    state: 'requested' | 'stopped';
    pendingOperations: readonly ExecutionPendingOperation[];
  }>;
  checkpoint(signal: AbortSignal): Promise<ExecutorCheckpoint>;
}

export type ExecutorEventSink = (event: ExecutorEvent) => Promise<void>;

/** Harness depends on this interface; the application registers concrete implementations. */
export interface ExecutorPort {
  readonly identity: ExecutorIdentity;
  readonly capabilities: { checkpointVersions: readonly number[]; steering: boolean };
  start(
    spec: ExecutionSpec,
    context: HarnessExecutionContext,
    emit: ExecutorEventSink,
  ): Promise<ExecutorHandle>;
  resume(
    spec: ExecutionSpec,
    checkpoint: ExecutorCheckpoint,
    context: HarnessExecutionContext,
    emit: ExecutorEventSink,
  ): Promise<ExecutorHandle>;
}
