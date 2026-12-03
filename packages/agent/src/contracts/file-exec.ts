import type {
  CapabilityReference,
  EffectReceipt,
  ResultEffect,
  ResultFailure,
  ResultStatus,
} from './capabilities';
import type { ProcessGeneration, RunBinding } from './identity';

export const NATIVE_TOOL_NAMES = ['exec', 'file_read', 'file_write', 'file_edit'] as const;
export type NativeToolName = (typeof NATIVE_TOOL_NAMES)[number];

/** Created by the authenticated service boundary, never from model tool arguments. */
export interface WorkspaceFileExecSubject {
  /** Optional when an authenticated framework execution binding is the subject itself. */
  id?: string;
  binding?: RunBinding;
}

export interface WorkspaceFileExecPolicy {
  /** An existing dedicated directory. The filesystem root and home directory are rejected. */
  root: string;
  cwd?: string;
  operations: readonly NativeToolName[];
  access: 'read' | 'read-write';
  network?: 'deny' | 'allow';
  /** Relative subtrees denied to file tools and exec cwd selection; shell commands retain host authority. */
  deniedPaths?: readonly string[];
  /** Environment overrides; exec inherits the current process environment. */
  environment?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxReadBytes?: number;
  maxFileBytes?: number;
}

export interface WorkspaceFileExecLimits {
  timeoutMs: number;
  maxOutputBytes: number;
  maxReadBytes: number;
  maxFileBytes: number;
}

export interface WorkspaceFileExecAcquireInput {
  subject: WorkspaceFileExecSubject;
  capability: CapabilityReference;
  generation: ProcessGeneration;
  policy: WorkspaceFileExecPolicy;
  signal?: AbortSignal;
}

/** A grant is revalidated on acquisition and immediately before every dispatch. */
export interface WorkspaceFileExecAuthorizationInput {
  phase: 'acquire' | 'dispatch';
  subject: WorkspaceFileExecSubject;
  capability: CapabilityReference;
  generation: ProcessGeneration;
  policy: WorkspaceFileExecPolicy;
  leaseId?: string;
  operationId?: string;
  tool?: NativeToolName;
  signal?: AbortSignal;
}
export type WorkspaceFileExecAuthorize = (
  input: WorkspaceFileExecAuthorizationInput,
) => boolean | Promise<boolean>;

export interface WorkspaceFileExecInvocation {
  /** Unique logical invocation ID. Reusing it with different arguments is rejected. */
  operationId: string;
  callId?: string;
  signal?: AbortSignal;
  onOutput?(update: WorkspaceFileExecOutputUpdate): void;
}

export interface WorkspaceFileExecOutputUpdate {
  stream: 'stdout' | 'stderr';
  text: string;
  bytes: number;
}
export interface WorkspaceFileExecExecInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
}
export interface WorkspaceFileExecReadInput {
  path: string;
  offset?: number;
  limit?: number;
}
export interface WorkspaceFileExecWriteInput {
  path: string;
  content: string;
  /** null means create only. Existing-version checks are best effort, not an atomic CAS. */
  expectedVersion?: string | null;
}
export interface WorkspaceFileExecEditInput {
  path: string;
  edits: readonly { oldText: string; newText: string }[];
  expectedVersion?: string;
}
export type WorkspaceFileExecOperation =
  | { tool: 'exec'; input: WorkspaceFileExecExecInput }
  | { tool: 'file_read'; input: WorkspaceFileExecReadInput }
  | { tool: 'file_write'; input: WorkspaceFileExecWriteInput }
  | { tool: 'file_edit'; input: WorkspaceFileExecEditInput };

export interface WorkspaceFileExecExecValue {
  kind: 'exec';
  processMode: 'host-user';
  output: string;
  outputBytes: number;
  truncated: boolean;
  exitCode: number | null;
  signal: string | null;
  stoppedBy?: 'cancelled' | 'timed_out';
  /** True only for direct-process observation; it does not attest the whole process tree. */
  settled: boolean;
}
export type WorkspaceFileExecReadValue =
  | {
      kind: 'text';
      path: string;
      text: string;
      version: string;
      /** Bytes of `text` — this page, not the file. */
      bytes: number;
      /** Bytes of the whole file, so a page size is never mistaken for the file size. */
      totalBytes: number;
      /**
       * Line numbers count what a person sees: a trailing newline ends the last line instead of adding
       * one, so `"a\nb\n"` is two lines and an empty file is zero.
       */
      firstLine: number;
      lastLine: number;
      totalLines: number;
      truncated: boolean;
      /**
       * The next offset to request. Absent when the remaining content cannot be addressed by a line
       * offset — either nothing remains, or the byte cap cut inside a line (see `partialLine`). A
       * fictional offset here silently skips the rest of that line.
       */
      nextOffset?: number;
      /** The byte cap cut inside `lastLine`: the rest of it is not reachable through a line offset. */
      partialLine?: boolean;
    }
  | {
      kind: 'image';
      path: string;
      data: string;
      mimeType: string;
      version: string;
      bytes: number;
    };
export interface WorkspaceFileExecMutationValue {
  kind: 'write' | 'edit';
  path: string;
  version: string;
  previousVersion: string | null;
  bytes: number;
  changed: boolean;
  /**
   * How the content was committed.
   * - `atomic-create`: the file appears complete or not at all, and an existing file is never
   *   replaced (an exclusive link, so two concurrent creates cannot silently overwrite each other).
   * - `atomic-replace`: a complete replacement of an existing file.
   */
  atomicity: 'atomic-create' | 'atomic-replace';
  /**
   * The version precondition, and only what it can promise.
   * - `none`: none was requested.
   * - `exclusive`: `expectedVersion: null` on a create, enforced by the exclusive link itself.
   * - `checked-before-commit`: a replace whose version was compared with the observed one before
   *   committing. A mismatch is rejected outright; what this cannot promise is an external writer
   *   changing the file between that check and the rename.
   */
  conditional: 'none' | 'exclusive' | 'checked-before-commit';
  edits?: number;
  changes?: readonly { firstLine: number; removedLines: number; addedLines: number }[];
}
export type WorkspaceFileExecValue =
  | WorkspaceFileExecExecValue
  | WorkspaceFileExecReadValue
  | WorkspaceFileExecMutationValue;

export interface WorkspaceFileExecResult<
  T extends WorkspaceFileExecValue = WorkspaceFileExecValue,
> {
  schema: 'miao.file-exec.result/1';
  operationId: string;
  callId?: string;
  /** null attests an acquisition rejection before a resource lease or operation was dispatched. */
  leaseId: string | null;
  subject: WorkspaceFileExecSubject;
  generation: ProcessGeneration;
  tool: NativeToolName;
  status: ResultStatus;
  effect: ResultEffect;
  value?: T;
  error?: ResultFailure;
  receipt: EffectReceipt;
}

export interface WorkspaceFileExecAssurance {
  driver: string;
  platform: string;
  available: boolean;
  operations: readonly NativeToolName[];
  isolation: 'none';
  // These describe exec authority; file tools separately apply the workspace path policy.
  reads: 'host-user';
  writes: 'host-user';
  network: 'host';
  processSettlement: 'direct-child';
  durableJournal: boolean;
  reason?: string;
}

export interface WorkspaceFileExecDrainResult {
  leaseId: string;
  state: 'active' | 'revoked' | 'released';
  pendingOperationIds: string[];
  unknownOperationIds: string[];
  released: boolean;
  failures?: ResultFailure[];
}

/** Read from the existing grant/lease authority. This adapter never owns another grant store. */
export interface WorkspaceFileExecAuthoritySnapshot {
  subject: WorkspaceFileExecSubject;
  capability: CapabilityReference;
  generation: ProcessGeneration;
  policy: WorkspaceFileExecPolicy;
  state: 'active' | 'revoked' | 'released';
  revision: number;
  expiresAt?: number;
}
export interface WorkspaceFileExecAuthorityProvider {
  inspect(
    input: WorkspaceFileExecAuthorizationInput,
  ):
    | WorkspaceFileExecAuthoritySnapshot
    | undefined
    | Promise<WorkspaceFileExecAuthoritySnapshot | undefined>;
}
export interface WorkspaceFileExecOperationRecord {
  operationId: string;
  callId?: string;
  leaseId: string;
  subject: WorkspaceFileExecSubject;
  capability: CapabilityReference;
  generation: ProcessGeneration;
  operation: WorkspaceFileExecOperation;
}
/** Existing execution/operation authority persists these facts; no Agent Task is required. */
export interface WorkspaceFileExecOperationJournal {
  readonly durable: true;
  beforeDispatch(record: WorkspaceFileExecOperationRecord): Promise<void>;
  /** Idempotent for an identical receipt digest; a persistence failure never authorizes replay. */
  settled(result: WorkspaceFileExecResult): Promise<void>;
}
export interface WorkspaceFileExecExecutionResources {
  revoke(binding: RunBinding): void;
  drain(binding: RunBinding): Promise<WorkspaceFileExecDrainResult[]>;
  release(binding: RunBinding): Promise<WorkspaceFileExecDrainResult[]>;
}

export interface WorkspaceFileExecLease {
  readonly id: string;
  readonly subject: WorkspaceFileExecSubject;
  readonly capability: CapabilityReference;
  readonly generation: ProcessGeneration;
  readonly policy: WorkspaceFileExecPolicy;
  readonly assurance: WorkspaceFileExecAssurance;
  exec(
    input: WorkspaceFileExecExecInput,
    invocation: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult<WorkspaceFileExecExecValue>>;
  read(
    input: WorkspaceFileExecReadInput,
    invocation: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult<WorkspaceFileExecReadValue>>;
  write(
    input: WorkspaceFileExecWriteInput,
    invocation: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult<WorkspaceFileExecMutationValue>>;
  edit(
    input: WorkspaceFileExecEditInput,
    invocation: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult<WorkspaceFileExecMutationValue>>;
  /** Synchronously closes admission before signalling in-flight work. */
  revoke(reason?: string): void;
  drain(): Promise<WorkspaceFileExecDrainResult>;
  /** Revokes and drains; unknown effects remain in the returned receipt. */
  release(): Promise<WorkspaceFileExecDrainResult>;
}

export interface WorkspaceFileExecServicePort {
  acquire(input: WorkspaceFileExecAcquireInput): Promise<WorkspaceFileExecLease>;
  /** Validate provenance in-process; a serialized receipt alone is not trusted evidence. */
  verifyResult(result: unknown): result is WorkspaceFileExecResult;
  close(): Promise<WorkspaceFileExecDrainResult[]>;
}
