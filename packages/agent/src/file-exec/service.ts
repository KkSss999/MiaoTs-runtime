import { randomUUID } from 'node:crypto';
import type {
  WorkspaceFileExecAcquireInput,
  WorkspaceFileExecAssurance,
  WorkspaceFileExecAuthorize,
  WorkspaceFileExecDrainResult,
  WorkspaceFileExecEditInput,
  WorkspaceFileExecExecInput,
  WorkspaceFileExecExecValue,
  WorkspaceFileExecInvocation,
  WorkspaceFileExecLease,
  WorkspaceFileExecMutationValue,
  WorkspaceFileExecOperation,
  WorkspaceFileExecOperationJournal,
  WorkspaceFileExecPolicy,
  WorkspaceFileExecReadInput,
  WorkspaceFileExecReadValue,
  WorkspaceFileExecResult,
  WorkspaceFileExecServicePort,
  WorkspaceFileExecSubject,
  WorkspaceFileExecWriteInput,
} from '../contracts/file-exec';
import type { CapabilityReference } from '../contracts/capabilities';
import type { ProcessGeneration } from '../contracts/identity';
import type { WorkspaceFileExecDriver, WorkspaceFileExecDriverResult } from './driver';
import {
  contains,
  digest,
  errorInfo,
  fail,
  frozenCopy,
  validateAcquisition,
  validateOperation,
  type PreparedWorkspaceFileExecPolicy,
} from './domain';
import { NativeFileExecDriver } from './native';

export interface WorkspaceFileExecServiceOptions {
  /** Required authority. Neither possession of a reference nor an input policy is a grant. */
  authorize: WorkspaceFileExecAuthorize;
  driver?: WorkspaceFileExecDriver;
  maxOperations?: number;
  journal?: WorkspaceFileExecOperationJournal;
}
interface OperationRecord {
  signature: string;
  promise: Promise<WorkspaceFileExecResult>;
  resolve(result: WorkspaceFileExecResult): void;
  started: boolean;
  settled: boolean;
  result?: WorkspaceFileExecResult;
  finishing?: boolean;
  persisted: boolean;
  persistenceError?: { code: string; message: string };
}

/** Resource authority only: Agent/Task state and durable operation journals remain caller-owned. */
export class WorkspaceFileExecService implements WorkspaceFileExecServicePort {
  private readonly driver: WorkspaceFileExecDriver;
  private readonly leases = new Map<string, Lease>();
  private readonly results = new WeakSet<object>();
  private readonly operationOwners = new Map<string, string>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly uncertainRoots = new Map<string, Set<string>>();
  private closed = false;
  private readonly options: Readonly<WorkspaceFileExecServiceOptions>;

  constructor(options: WorkspaceFileExecServiceOptions) {
    if (typeof options?.authorize !== 'function')
      fail('FILE_EXEC_AUTHORITY_REQUIRED', 'A file/exec requires an authorization provider.');
    if (
      options.maxOperations !== undefined &&
      (!Number.isSafeInteger(options.maxOperations) || options.maxOperations < 1)
    )
      fail('FILE_EXEC_POLICY_INVALID', 'maxOperations must be a positive integer.');
    this.options = Object.freeze({ ...options });
    this.driver = options.driver ?? new NativeFileExecDriver();
  }

  async acquire(input: WorkspaceFileExecAcquireInput): Promise<WorkspaceFileExecLease> {
    if (this.closed) fail('FILE_EXEC_CLOSED', 'The file/exec service is closed.');
    validateAcquisition(input);
    const ownerSignal = input.signal;
    const snapshot = frozenCopy({
      subject: input.subject,
      capability: input.capability,
      generation: input.generation,
      policy: input.policy,
    });
    if (ownerSignal?.aborted)
      fail('FILE_EXEC_CANCELLED', 'Cancelled before file/exec acquisition.');
    const environment = await this.driver.prepare(snapshot.policy);
    const authorized = await this.options.authorize({
      phase: 'acquire',
      ...snapshot,
      policy: environment.policy,
      signal: ownerSignal,
    });
    if (authorized !== true)
      fail(
        'FILE_EXEC_PERMISSION_DENIED',
        'The subject does not hold the requested file/exec grant.',
      );
    const assurance = await this.driver.availability();
    if (!assurance.available)
      fail('FILE_EXEC_UNAVAILABLE', assurance.reason ?? 'The File/Exec adapter is unavailable.');
    const unavailable = environment.policy.operations.filter(
      (operation) => !assurance.operations.includes(operation),
    );
    if (unavailable.length)
      fail(
        'FILE_EXEC_OPERATION_UNAVAILABLE',
        'The configured File/Exec adapter does not provide: ' + unavailable.join(', ') + '.',
      );
    if (this.closed || ownerSignal?.aborted)
      fail('FILE_EXEC_CANCELLED', 'The file/exec owner closed during acquisition.');
    const key = environment.rootIdentity.dev + ':' + environment.rootIdentity.ino;
    for (const existing of this.leases.values()) {
      if (
        (contains(existing.policy.root, environment.policy.root) ||
          contains(environment.policy.root, existing.policy.root)) &&
        (existing.policy.root !== environment.policy.root || existing.rootKey !== key)
      )
        fail(
          'FILE_EXEC_SCOPE_OVERLAP',
          'Overlapping file/exec roots cannot hold independent mutation queues or unresolved effects. Reuse the same root.',
        );
    }
    const id = 'file/exec_' + randomUUID();
    const lease = new Lease(
      id,
      snapshot,
      environment,
      frozenCopy({ ...assurance, durableJournal: Boolean(this.options.journal) }),
      {
        authorize: this.options.authorize,
        driver: this.driver,
        journal: this.options.journal,
        reserve: (operationId) => {
          const existing = this.operationOwners.get(operationId);
          if (existing)
            fail(
              'FILE_EXEC_OPERATION_CONFLICT',
              'The operation ID already belongs to a file/exec invocation.',
            );
          if (this.operationOwners.size >= (this.options.maxOperations ?? 10_000))
            fail(
              'FILE_EXEC_OPERATION_LIMIT',
              'The file/exec operation history is full. Close this service after persisting its results.',
            );
          this.operationOwners.set(operationId, id);
        },
        schedule: (key, operation) => this.schedule(key, operation),
        blocked: (key) => Boolean(this.uncertainRoots.get(key)?.size),
        uncertain: (key, operationId) => {
          const pending = this.uncertainRoots.get(key) ?? new Set<string>();
          pending.add(operationId);
          this.uncertainRoots.set(key, pending);
        },
        persisted: (key, operationId) => {
          const pending = this.uncertainRoots.get(key);
          pending?.delete(operationId);
          if (!pending?.size) this.uncertainRoots.delete(key);
        },
        trusted: (result) => {
          this.results.add(result);
        },
        released: () => {
          this.leases.delete(id);
        },
      },
      ownerSignal,
    );
    this.leases.set(id, lease);
    return lease;
  }

  private schedule(key: string, operation: () => Promise<void>): void {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    this.queues.set(key, current);
    void current.then(
      () => {
        if (this.queues.get(key) === current) this.queues.delete(key);
      },
      () => {
        if (this.queues.get(key) === current) this.queues.delete(key);
      },
    );
  }
  verifyResult(result: unknown): result is WorkspaceFileExecResult {
    return typeof result === 'object' && result !== null && this.results.has(result);
  }
  async close(): Promise<WorkspaceFileExecDrainResult[]> {
    this.closed = true;
    const leases = [...this.leases.values()];
    for (const lease of leases) lease.revoke('WorkspaceFileExec service closed.');
    return Promise.all(leases.map((lease) => lease.release()));
  }
}

interface LeasePorts {
  authorize: WorkspaceFileExecAuthorize;
  driver: WorkspaceFileExecDriver;
  journal?: WorkspaceFileExecOperationJournal;
  reserve(operationId: string): void;
  schedule(key: string, operation: () => Promise<void>): void;
  blocked(key: string): boolean;
  uncertain(key: string, operationId: string): void;
  persisted(key: string, operationId: string): void;
  trusted(result: WorkspaceFileExecResult): void;
  released(): void;
}
class Lease implements WorkspaceFileExecLease {
  readonly subject: WorkspaceFileExecSubject;
  readonly capability: CapabilityReference;
  readonly generation: ProcessGeneration;
  readonly policy: WorkspaceFileExecPolicy;
  private state: 'active' | 'revoked' | 'released' = 'active';
  private readonly lifetime = new AbortController();
  private readonly operations = new Map<string, OperationRecord>();
  readonly rootKey: string;
  private readonly ownerAbort: () => void;

  constructor(
    readonly id: string,
    input: Omit<WorkspaceFileExecAcquireInput, 'signal'>,
    private readonly environment: PreparedWorkspaceFileExecPolicy,
    readonly assurance: WorkspaceFileExecAssurance,
    private readonly ports: LeasePorts,
    private readonly ownerSignal?: AbortSignal,
  ) {
    this.subject = input.subject;
    this.capability = input.capability;
    this.generation = input.generation;
    this.policy = environment.policy;
    this.rootKey = environment.rootIdentity.dev + ':' + environment.rootIdentity.ino;
    this.ownerAbort = () => this.revoke('WorkspaceFileExec owner cancelled.');
    ownerSignal?.addEventListener('abort', this.ownerAbort, { once: true });
    if (ownerSignal?.aborted) this.ownerAbort();
  }

  exec(
    input: WorkspaceFileExecExecInput,
    invocation: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult<WorkspaceFileExecExecValue>> {
    return this.invoke({ tool: 'exec', input }, invocation) as Promise<
      WorkspaceFileExecResult<WorkspaceFileExecExecValue>
    >;
  }
  read(
    input: WorkspaceFileExecReadInput,
    invocation: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult<WorkspaceFileExecReadValue>> {
    return this.invoke({ tool: 'file_read', input }, invocation) as Promise<
      WorkspaceFileExecResult<WorkspaceFileExecReadValue>
    >;
  }
  write(
    input: WorkspaceFileExecWriteInput,
    invocation: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult<WorkspaceFileExecMutationValue>> {
    return this.invoke({ tool: 'file_write', input }, invocation) as Promise<
      WorkspaceFileExecResult<WorkspaceFileExecMutationValue>
    >;
  }
  edit(
    input: WorkspaceFileExecEditInput,
    invocation: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult<WorkspaceFileExecMutationValue>> {
    return this.invoke({ tool: 'file_edit', input }, invocation) as Promise<
      WorkspaceFileExecResult<WorkspaceFileExecMutationValue>
    >;
  }

  private invoke(
    operationInput: WorkspaceFileExecOperation,
    invocationInput: WorkspaceFileExecInvocation,
  ): Promise<WorkspaceFileExecResult> {
    const invocation =
      invocationInput &&
      Object.freeze({
        operationId: invocationInput.operationId,
        callId: invocationInput.callId,
        signal: invocationInput.signal,
        onOutput: invocationInput.onOutput,
      });
    if (
      !invocation ||
      typeof invocation.operationId !== 'string' ||
      !invocation.operationId.trim() ||
      invocation.operationId.includes('\0') ||
      (invocation.callId !== undefined &&
        (typeof invocation.callId !== 'string' || !invocation.callId.trim()))
    )
      return Promise.reject(
        new Error(
          'FILE_EXEC_OPERATION_INVALID: A stable operation ID and optional call ID are required.',
        ),
      );
    let operation: WorkspaceFileExecOperation;
    try {
      operation = frozenCopy(operationInput);
    } catch {
      return Promise.reject(
        new Error('FILE_EXEC_ARGUMENTS_INVALID: Arguments must be serializable.'),
      );
    }
    const signature = digest({ operation, callId: invocation.callId });
    const existing = this.operations.get(invocation.operationId);
    if (existing) {
      if (existing.signature !== signature)
        return Promise.reject(
          new Error(
            'FILE_EXEC_OPERATION_CONFLICT: Operation IDs cannot be reused for different arguments.',
          ),
        );
      // An idempotent retry returns the retained outcome. It never dispatches the operation again.
      return existing.promise;
    }
    try {
      this.ports.reserve(invocation.operationId);
    } catch (error) {
      return Promise.reject(error);
    }
    let resolve!: (result: WorkspaceFileExecResult) => void;
    const promise = new Promise<WorkspaceFileExecResult>((complete) => {
      resolve = complete;
    });
    const record: OperationRecord = {
      signature,
      promise,
      resolve,
      started: false,
      settled: false,
      persisted: !this.ports.journal,
    };
    this.operations.set(invocation.operationId, record);
    const signal = new AbortController();
    const abort = () => {
      if (!signal.signal.aborted) signal.abort();
      // A queued invocation has not acquired resources. Its caller need not wait for a different
      // lease's long-running command; its queue placeholder still preserves global ordering.
      if (!record.started && !record.result && !record.finishing)
        void finish({
          status: 'failed',
          effect: 'not_applied',
          settled: true,
          error: { code: 'FILE_EXEC_CANCELLED', message: 'Cancelled before operation dispatch.' },
        });
    };
    const finish = async (input: WorkspaceFileExecDriverResult) => {
      if (record.result || record.finishing) return;
      record.finishing = true;
      let outcome: WorkspaceFileExecDriverResult;
      try {
        outcome = frozenCopy(input);
        if (
          !outcome ||
          typeof outcome.settled !== 'boolean' ||
          !['returned', 'failed', 'partial', 'unknown', 'pending'].includes(outcome.status) ||
          !['observed', 'committed', 'not_applied', 'partial', 'unknown'].includes(
            outcome.effect,
          ) ||
          (outcome.status === 'returned' && !outcome.value) ||
          (outcome.effect === 'not_applied' && (outcome.status !== 'failed' || !outcome.settled)) ||
          (outcome.error &&
            (typeof outcome.error.code !== 'string' || typeof outcome.error.message !== 'string'))
        )
          throw new Error('Invalid driver result.');
      } catch {
        outcome = {
          status: 'unknown',
          effect: 'unknown',
          settled: false,
          error: {
            code: 'FILE_EXEC_DRIVER_PROTOCOL',
            message: 'The file/exec driver did not return a valid serializable result.',
          },
        };
      }
      record.settled = outcome.settled;
      const seal = (outcome: WorkspaceFileExecDriverResult): WorkspaceFileExecResult => {
        const payload = {
          schema: 'miao.file-exec.result/1' as const,
          operationId: invocation.operationId,
          ...(invocation.callId !== undefined ? { callId: invocation.callId } : {}),
          leaseId: this.id,
          subject: this.subject,
          generation: this.generation,
          tool: operation.tool,
          status: outcome.status,
          effect: outcome.effect,
          ...(outcome.value !== undefined ? { value: outcome.value } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
        };
        return frozenCopy({
          ...payload,
          receipt: {
            id: invocation.callId ?? invocation.operationId,
            tool: operation.tool,
            schemaId: 'miao.file-exec.result/1',
            resultVersion: 1,
            status: outcome.status,
            effect: outcome.effect,
            valid: true,
            issues: [],
            dataDigest: digest(payload),
            businessOutcome: 'unverified' as const,
            references: [
              { field: 'operationId', value: invocation.operationId },
              { field: 'leaseId', value: this.id },
              { field: 'generation', value: this.generation },
            ],
          },
        });
      };
      let result = seal(outcome);
      this.ports.trusted(result);
      if (this.ports.journal)
        try {
          await this.ports.journal.settled(result);
          record.persisted = true;
        } catch (error) {
          record.persistenceError = {
            code: 'FILE_EXEC_RESULT_PERSISTENCE_FAILED',
            message: errorInfo(error).message,
          };
          result = seal({
            ...outcome,
            status:
              outcome.effect === 'unknown' || outcome.effect === 'not_applied'
                ? 'unknown'
                : 'partial',
            effect: outcome.effect === 'not_applied' ? 'unknown' : outcome.effect,
            error: record.persistenceError,
          });
        }
      if (operation.tool !== 'file_read' && (!outcome.settled || !record.persisted))
        this.ports.uncertain(this.rootKey, invocation.operationId);
      record.result = result;
      this.ports.trusted(result);
      this.lifetime.signal.removeEventListener('abort', abort);
      invocation.signal?.removeEventListener('abort', abort);
      record.resolve(result);
    };
    const admit = async () => {
      if (this.state !== 'active' || signal.signal.aborted)
        fail('FILE_EXEC_REVOKED', 'The file/exec lease is no longer active.');
      validateOperation(operation, this.policy, this.environment.limits);
      if (operation.tool !== 'file_read' && this.ports.blocked(this.rootKey))
        fail(
          'FILE_EXEC_RESOURCE_UNSETTLED',
          'An earlier operation in this scope is still running or its result could not be recorded.',
        );
      const allowed = await this.ports.authorize({
        phase: 'dispatch',
        subject: this.subject,
        capability: this.capability,
        generation: this.generation,
        policy: this.policy,
        leaseId: this.id,
        operationId: invocation.operationId,
        tool: operation.tool,
        signal: signal.signal,
      });
      if (allowed !== true)
        fail('FILE_EXEC_PERMISSION_DENIED', 'The file/exec grant is no longer valid.');
      if (this.state !== 'active' || signal.signal.aborted)
        fail('FILE_EXEC_REVOKED', 'The file/exec lease was revoked before dispatch.');
    };
    const execute = async () => {
      if (record.result || record.finishing) return;
      record.started = true;
      let dispatched = false;
      try {
        await admit();
        dispatched = true;
        await this.ports.journal?.beforeDispatch(
          frozenCopy({
            operationId: invocation.operationId,
            callId: invocation.callId,
            leaseId: this.id,
            subject: this.subject,
            capability: this.capability,
            generation: this.generation,
            operation,
          }),
        );
        await finish(
          await this.ports.driver.run(this.environment, operation, {
            ...invocation,
            signal: signal.signal,
            admit,
            onOutput: invocation.onOutput
              ? (update) => {
                  if (!record.result && this.state === 'active' && !signal.signal.aborted)
                    invocation.onOutput?.(update);
                }
              : undefined,
          }),
        );
      } catch (error) {
        await finish({
          status: dispatched ? 'unknown' : 'failed',
          effect: dispatched ? 'unknown' : 'not_applied',
          settled: !dispatched,
          error: errorInfo(error),
        });
      }
    };
    this.lifetime.signal.addEventListener('abort', abort, { once: true });
    invocation.signal?.addEventListener('abort', abort, { once: true });
    if (this.lifetime.signal.aborted || invocation.signal?.aborted) abort();
    if (!record.result) {
      if (operation.tool === 'file_read') void execute();
      else this.ports.schedule(this.rootKey, execute);
    }
    return promise;
  }

  revoke(reason = 'WorkspaceFileExec lease revoked.'): void {
    if (this.state !== 'active') return;
    this.state = 'revoked';
    this.lifetime.abort(reason);
  }
  async drain(): Promise<WorkspaceFileExecDrainResult> {
    await Promise.all([...this.operations.values()].map((record) => record.promise));
    // Process quiescence and effect reconciliation are independent. A supervisor can
    // finish containment cleanup, but cannot upgrade an unknown effect receipt.
    if (this.ports.driver.drain)
      for (const [id, record] of this.operations) {
        if (record.settled) continue;
        try {
          if (await this.ports.driver.drain(id)) record.settled = true;
        } catch {
          /* Keep ownership until the supervisor can attest settlement. */
        }
      }
    if (this.ports.journal)
      for (const record of this.operations.values()) {
        if (record.persisted || !record.result) continue;
        try {
          await this.ports.journal.settled(record.result);
          record.persisted = true;
          record.persistenceError = undefined;
        } catch (error) {
          record.persistenceError = {
            code: 'FILE_EXEC_RESULT_PERSISTENCE_FAILED',
            message: errorInfo(error).message,
          };
        }
      }
    for (const [id, record] of this.operations)
      if (record.settled && record.persisted) this.ports.persisted(this.rootKey, id);
    return {
      leaseId: this.id,
      state: this.state,
      pendingOperationIds: [...this.operations]
        .filter(([, record]) => !record.result || !record.settled || !record.persisted)
        .map(([id]) => id),
      unknownOperationIds: [...this.operations]
        .filter(
          ([, record]) =>
            record.result?.effect === 'unknown' ||
            record.result?.status === 'pending' ||
            !record.settled,
        )
        .map(([id]) => id),
      released: this.state === 'released',
      ...([...this.operations.values()].some((record) => record.persistenceError)
        ? {
            failures: [...this.operations.values()].flatMap((record) =>
              record.persistenceError ? [record.persistenceError] : [],
            ),
          }
        : {}),
    };
  }
  async release(): Promise<WorkspaceFileExecDrainResult> {
    this.revoke();
    const result = await this.drain();
    if (!result.pendingOperationIds.length) {
      this.state = 'released';
      this.ownerSignal?.removeEventListener('abort', this.ownerAbort);
      this.ports.released();
    }
    return { ...result, state: this.state, released: this.state === 'released' };
  }
}
