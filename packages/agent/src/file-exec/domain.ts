import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  WorkspaceFileExecAcquireInput,
  WorkspaceFileExecLimits,
  WorkspaceFileExecOperation,
  WorkspaceFileExecPolicy,
} from '../contracts/file-exec';

export class WorkspaceFileExecError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceFileExecError';
  }
}
export function fail(code: string, message: string): never {
  throw new WorkspaceFileExecError(code, message);
}
export function errorInfo(error: unknown) {
  return {
    code: error instanceof WorkspaceFileExecError ? error.code : 'FILE_EXEC_FAILED',
    message: error instanceof Error ? error.message : String(error),
  };
}
export function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  );
}
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map(
        (key) => JSON.stringify(key) + ':' + canonicalJson((value as Record<string, unknown>)[key]),
      )
      .join(',') +
    '}'
  );
}
export function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
export function frozenCopy<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  const freeze = (item: unknown): void => {
    if (item && typeof item === 'object') {
      Object.values(item).forEach(freeze);
      Object.freeze(item);
    }
  };
  freeze(copy);
  return copy;
}
export function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}
export function validateAcquisition(input: WorkspaceFileExecAcquireInput): void {
  if (
    !input ||
    !input.subject ||
    (input.subject.id === undefined ? !input.subject.binding : !text(input.subject.id)) ||
    !text(input.capability?.id) ||
    !(typeof input.capability.version === 'string'
      ? text(input.capability.version)
      : Number.isSafeInteger(input.capability.version) && input.capability.version > 0) ||
    !(typeof input.generation === 'string'
      ? text(input.generation)
      : Number.isSafeInteger(input.generation) && input.generation >= 0) ||
    (input.capability.grantId !== undefined && !text(input.capability.grantId)) ||
    (input.capability.leaseId !== undefined && !text(input.capability.leaseId))
  )
    fail(
      'FILE_EXEC_IDENTITY_INVALID',
      'A file/exec requires an authenticated subject, capability version and process generation.',
    );
  if (input.capability.generation !== undefined && input.capability.generation !== input.generation)
    fail(
      'FILE_EXEC_GENERATION_MISMATCH',
      'The capability belongs to a different process generation.',
    );
  const binding = input.subject.binding;
  if (
    binding &&
    (!text(binding.workspaceId) ||
      !text(binding.sessionId) ||
      (binding.agentId !== null && !text(binding.agentId)) ||
      (binding.taskId != null && !text(binding.taskId)) ||
      (binding.executionId != null && !text(binding.executionId)) ||
      (binding.generation !== undefined && binding.generation !== input.generation))
  )
    fail(
      'FILE_EXEC_IDENTITY_INVALID',
      'The run binding is invalid or belongs to a different generation.',
    );
}
export function limit(
  value: number | undefined,
  fallback: number,
  maximum: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
    fail('FILE_EXEC_POLICY_INVALID', `${label} must be an integer between 1 and ${maximum}.`);
  return value;
}
export interface PreparedWorkspaceFileExecPolicy {
  policy: WorkspaceFileExecPolicy;
  limits: WorkspaceFileExecLimits;
  rootIdentity: { dev: string; ino: string };
}
export function validateOperation(
  operation: WorkspaceFileExecOperation,
  policy: WorkspaceFileExecPolicy,
  limits: WorkspaceFileExecLimits,
): void {
  if (!policy.operations.includes(operation.tool))
    fail('FILE_EXEC_PERMISSION_DENIED', `The grant does not allow ${operation.tool}.`);
  if (
    (operation.tool === 'file_write' || operation.tool === 'file_edit') &&
    policy.access !== 'read-write'
  )
    fail('FILE_EXEC_PERMISSION_DENIED', 'This operation requires read-write access.');
  const input = operation.input;
  if (operation.tool === 'exec') {
    if (!text(operation.input.command))
      fail('FILE_EXEC_ARGUMENTS_INVALID', 'command must be a nonempty string.');
    if (operation.input.cwd !== undefined && !text(operation.input.cwd))
      fail('FILE_EXEC_ARGUMENTS_INVALID', 'cwd must be a path.');
    if (operation.input.timeoutMs !== undefined)
      limit(operation.input.timeoutMs, limits.timeoutMs, limits.timeoutMs, 'timeoutMs');
    return;
  }
  if (!('path' in input) || !text(input.path))
    fail('FILE_EXEC_ARGUMENTS_INVALID', 'path must be a nonempty filesystem path.');
  const target = path.resolve(policy.cwd ?? policy.root, input.path);
  if (
    !contains(policy.root, target) ||
    (policy.deniedPaths ?? []).some((relative) =>
      contains(path.resolve(policy.root, relative), target),
    )
  )
    fail('FILE_EXEC_PATH_DENIED', 'The requested path is outside the authorized file scope.');
  if (operation.tool === 'file_read') {
    for (const value of [operation.input.offset, operation.input.limit])
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
        fail('FILE_EXEC_ARGUMENTS_INVALID', 'offset and limit must be positive integers.');
  } else if (operation.tool === 'file_write') {
    if (
      typeof operation.input.content !== 'string' ||
      Buffer.byteLength(operation.input.content) > limits.maxFileBytes
    )
      fail(
        'FILE_EXEC_ARGUMENTS_INVALID',
        'content exceeds the authorized file size or is not text.',
      );
    if (
      operation.input.expectedVersion !== undefined &&
      operation.input.expectedVersion !== null &&
      !text(operation.input.expectedVersion)
    )
      fail('FILE_EXEC_ARGUMENTS_INVALID', 'expectedVersion must be a version string or null.');
  } else {
    if (
      !Array.isArray(operation.input.edits) ||
      operation.input.edits.length < 1 ||
      operation.input.edits.length > 100 ||
      operation.input.edits.some(
        (edit) =>
          !edit ||
          typeof edit.oldText !== 'string' ||
          !edit.oldText ||
          typeof edit.newText !== 'string',
      ) ||
      Buffer.byteLength(JSON.stringify(operation.input.edits)) > limits.maxFileBytes ||
      (operation.input.expectedVersion !== undefined && !text(operation.input.expectedVersion))
    )
      fail(
        'FILE_EXEC_ARGUMENTS_INVALID',
        'edits must contain 1–100 exact, nonempty replacements within the authorized size limit.',
      );
  }
}
