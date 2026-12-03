import type { RunBinding } from '../contracts/identity';
import type {
  WorkspaceFileExecAcquireInput,
  WorkspaceFileExecAuthorityProvider,
  WorkspaceFileExecAuthorize,
  WorkspaceFileExecDrainResult,
  WorkspaceFileExecExecutionResources,
  WorkspaceFileExecLease,
  WorkspaceFileExecOperationJournal,
  WorkspaceFileExecResult,
  WorkspaceFileExecServicePort,
  NativeToolName,
} from '../contracts/file-exec';
import type { ToolResultAuthority } from '../core/protocol';
import {
  createNativeTools,
  createNativeToolResultAuthority,
  NativeToolExecutionError,
  type NativeToolsOptions,
} from '../native-tools';
import { createWorkspaceFileExecAuthorizationProvider } from './authorization';
import { digest, errorInfo, fail, frozenCopy, validateAcquisition } from './domain';
import type { WorkspaceFileExecDriver } from './driver';
import { WorkspaceFileExecService } from './service';

export interface WorkspaceFileExecBindingRequest {
  binding: RunBinding;
  tool: NativeToolName;
  callId: string;
  signal: AbortSignal;
}
export interface WorkspaceFileExecModuleOptions {
  service?: WorkspaceFileExecServicePort;
  authorize?: WorkspaceFileExecAuthorize;
  authority?: WorkspaceFileExecAuthorityProvider;
  driver?: WorkspaceFileExecDriver;
  journal?: WorkspaceFileExecOperationJournal;
  /** Reads current authenticated grants. Tool arguments cannot choose any of these values. */
  resolveAcquisition?(
    request: WorkspaceFileExecBindingRequest,
  ):
    | Omit<WorkspaceFileExecAcquireInput, 'signal'>
    | Promise<Omit<WorkspaceFileExecAcquireInput, 'signal'>>;
}
interface BindingLease {
  binding: RunBinding;
  controller: AbortController;
  acquisition?: Promise<WorkspaceFileExecLease>;
  lease?: WorkspaceFileExecLease;
}
function keyOf(binding: RunBinding): string {
  const text = (value: unknown) =>
    typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0');
  if (
    !binding ||
    !text(binding.workspaceId) ||
    !text(binding.sessionId) ||
    !text(binding.taskId) ||
    !text(binding.executionId) ||
    (binding.agentId !== null && !text(binding.agentId)) ||
    !(typeof binding.generation === 'string'
      ? text(binding.generation)
      : Number.isSafeInteger(binding.generation) && binding.generation! >= 0)
  )
    fail(
      'FILE_EXEC_EXECUTION_BINDING_REQUIRED',
      'Agent tools require the exact active Task, Execution and process generation.',
    );
  return digest(binding);
}

/** Application assembly over the existing execution authority; it never creates Agent work. */
export class WorkspaceFileExecModule implements WorkspaceFileExecExecutionResources {
  readonly service: WorkspaceFileExecServicePort;
  private readonly bindings = new Map<string, BindingLease>();
  private readonly closedBindings = new Set<string>();
  private readonly admissions = new WeakSet<object>();
  private closed = false;
  private readonly options: Readonly<WorkspaceFileExecModuleOptions>;
  constructor(options: WorkspaceFileExecModuleOptions) {
    if (
      options.service &&
      (options.authority || options.authorize || options.driver || options.journal)
    )
      fail(
        'FILE_EXEC_CONFIGURATION_INVALID',
        'Configure one service or one file/exec assembly, not two authorities.',
      );
    if (options.authorize && options.authority)
      fail('FILE_EXEC_CONFIGURATION_INVALID', 'Configure one grant authority.');
    this.options = Object.freeze({ ...options });
    const service =
      options.service ??
      new WorkspaceFileExecService({
        authorize:
          options.authorize ??
          ((options.authority
            ? createWorkspaceFileExecAuthorizationProvider(options.authority)
            : undefined) as WorkspaceFileExecAuthorize),
        driver: options.driver,
        journal: options.journal,
      });
    this.service = {
      acquire: (input) => service.acquire(input),
      close: () => service.close(),
      verifyResult: (value): value is WorkspaceFileExecResult =>
        service.verifyResult(value) ||
        Boolean(value && typeof value === 'object' && this.admissions.has(value)),
    };
  }
  /** Ordinary services acquire directly with their authenticated subject; no synthetic Task is needed. */
  open(input: WorkspaceFileExecAcquireInput): Promise<WorkspaceFileExecLease> {
    if (this.closed) return Promise.reject(new Error('FILE_EXEC_CLOSED'));
    return this.service.acquire(input);
  }
  createTools(getBinding: () => RunBinding, options: Omit<NativeToolsOptions, 'lease'> = {}) {
    return createNativeTools(this.service, {
      ...options,
      lease: async (request) => {
        const binding = frozenCopy(getBinding()),
          key = keyOf(binding);
        if (this.closed || this.closedBindings.has(key))
          fail('FILE_EXEC_ADMISSION_CLOSED', 'This execution no longer admits native operations.');
        let entry = this.bindings.get(key);
        if (!entry) {
          entry = { binding, controller: new AbortController() };
          this.bindings.set(key, entry);
        }
        if (!entry.acquisition) {
          const target = entry;
          target.acquisition = this.acquireBound(
            target,
            request.tool,
            request.callId,
            request.signal,
          );
          const pending = target.acquisition;
          void pending.catch(() => {
            if (target.acquisition === pending && !target.lease) target.acquisition = undefined;
          });
        }
        const acquisition = entry.acquisition;
        if (!acquisition)
          fail(
            'FILE_EXEC_ACQUISITION_UNAVAILABLE',
            'The execution has no active file/exec acquisition.',
          );
        try {
          return await acquisition;
        } catch (error) {
          // Several calls can share acquisition, but each refusal belongs to its own call.
          if (
            error instanceof NativeToolExecutionError &&
            this.admissions.has(error.result) &&
            (error.result.callId !== request.callId || error.result.tool !== request.tool)
          )
            throw this.admissionFailure(
              entry,
              request.tool,
              request.callId,
              error,
              error.result.subject,
            );
          throw error;
        }
      },
    });
  }
  private async acquireBound(
    entry: BindingLease,
    tool: NativeToolName,
    callId: string,
    caller?: AbortSignal,
  ): Promise<WorkspaceFileExecLease> {
    const signal = caller
      ? AbortSignal.any([caller, entry.controller.signal])
      : entry.controller.signal;
    let input: Omit<WorkspaceFileExecAcquireInput, 'signal'> | undefined;
    try {
      signal.throwIfAborted();
      if (!this.options.resolveAcquisition)
        fail('FILE_EXEC_AUTHORITY_UNAVAILABLE', 'No native capability resolver is configured.');
      input = await this.options.resolveAcquisition({
        binding: entry.binding,
        tool,
        callId,
        signal,
      });
      validateAcquisition(input);
      if (
        input.generation !== entry.binding.generation ||
        !input.subject.binding ||
        digest(input.subject.binding) !== digest(entry.binding)
      )
        fail(
          'FILE_EXEC_BINDING_MISMATCH',
          'The capability resolver returned a different execution or generation.',
        );
      signal.throwIfAborted();
      const lease = await this.service.acquire({ ...input, signal: entry.controller.signal });
      entry.lease = lease;
      if (!lease.assurance.durableJournal) {
        await lease.release();
        fail(
          'FILE_EXEC_JOURNAL_REQUIRED',
          'Agent native effects require the existing durable operation authority.',
        );
      }
      if (
        this.closed ||
        entry.controller.signal.aborted ||
        this.closedBindings.has(keyOf(entry.binding))
      ) {
        await lease.release();
        fail('FILE_EXEC_ADMISSION_CLOSED', 'The execution closed while acquiring its environment.');
      }
      return lease;
    } catch (error) {
      // Only a validated, matching acquisition can attest this pre-dispatch rejection.
      // Capability lookup failures without an authenticated subject remain ordinary errors.
      const subject =
        input &&
        input.generation === entry.binding.generation &&
        input.subject.binding &&
        digest(input.subject.binding) === digest(entry.binding)
          ? input.subject
          : { binding: entry.binding };
      throw this.admissionFailure(entry, tool, callId, error, subject);
    }
  }
  private admissionFailure(
    entry: BindingLease,
    tool: NativeToolName,
    callId: string,
    error: unknown,
    subject = { binding: entry.binding } as WorkspaceFileExecAcquireInput['subject'],
  ): NativeToolExecutionError {
    const failure =
      error instanceof NativeToolExecutionError && this.admissions.has(error.result)
        ? error.result.error!
        : errorInfo(error);
    const operationId = 'native_' + digest({ binding: entry.binding, callId });
    const payload = {
      schema: 'miao.file-exec.result/1' as const,
      operationId,
      callId,
      leaseId: entry.lease?.id ?? null,
      subject: frozenCopy(subject),
      generation: entry.binding.generation!,
      tool,
      status: 'failed' as const,
      effect: 'not_applied' as const,
      error: failure,
    };
    const result: WorkspaceFileExecResult = frozenCopy({
      ...payload,
      receipt: {
        id: callId,
        tool,
        schemaId: 'miao.file-exec.result/1',
        resultVersion: 1,
        status: 'failed',
        effect: 'not_applied',
        valid: true,
        issues: [],
        dataDigest: digest(payload),
        businessOutcome: 'unverified',
      },
    });
    this.admissions.add(result);
    return new NativeToolExecutionError({
      content: [{ type: 'text', text: JSON.stringify(result) }],
      details: result,
    });
  }
  toolResultAuthority(getBinding: () => RunBinding): ToolResultAuthority {
    return createNativeToolResultAuthority(this.service, () => {
      const binding = getBinding();
      keyOf(binding);
      return { binding, generation: binding.generation! };
    });
  }
  revoke(binding: RunBinding): void {
    const key = keyOf(binding);
    this.closedBindings.add(key);
    const entry = this.bindings.get(key);
    entry?.controller.abort(new Error('FILE_EXEC_EXECUTION_REVOKED'));
    entry?.lease?.revoke('Execution admission closed.');
  }
  async drain(binding: RunBinding): Promise<WorkspaceFileExecDrainResult[]> {
    const entry = this.bindings.get(keyOf(binding));
    if (!entry) return [];
    try {
      await entry.acquisition;
    } catch {
      /* No operation was dispatched by an unsuccessful acquisition. */
    }
    return entry.lease ? [await entry.lease.drain()] : [];
  }
  async release(binding: RunBinding): Promise<WorkspaceFileExecDrainResult[]> {
    this.revoke(binding);
    const key = keyOf(binding),
      entry = this.bindings.get(key);
    if (!entry) return [];
    try {
      await entry.acquisition;
    } catch {
      /* Retain any acquired lease, but never invent one. */
    }
    if (!entry.lease) {
      this.bindings.delete(key);
      return [];
    }
    const result = await entry.lease.release();
    if (result.released) this.bindings.delete(key);
    return [result];
  }
  async close(): Promise<WorkspaceFileExecDrainResult[]> {
    this.closed = true;
    for (const entry of this.bindings.values()) this.revoke(entry.binding);
    await Promise.all(
      [...this.bindings.values()].map((entry) => entry.acquisition?.catch(() => undefined)),
    );
    return this.service.close();
  }
}
export function createWorkspaceFileExecModule(
  options: WorkspaceFileExecModuleOptions,
): WorkspaceFileExecModule {
  return new WorkspaceFileExecModule(options);
}
