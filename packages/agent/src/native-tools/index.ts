import { Type } from 'typebox';
import type {
  AgentTool,
  AgentToolResult,
  ToolResultAuthority,
  ToolResultAuthorityContext,
} from '../core/protocol';
import type { RunBinding, ProcessGeneration } from '../contracts/identity';
import { digest } from '../file-exec/domain';
import {
  NATIVE_TOOL_NAMES,
  type NativeToolName,
  type WorkspaceFileExecLease,
  type WorkspaceFileExecResult,
  type WorkspaceFileExecServicePort,
  type WorkspaceFileExecExecInput,
  type WorkspaceFileExecReadInput,
  type WorkspaceFileExecWriteInput,
  type WorkspaceFileExecEditInput,
} from '../contracts/file-exec';

export interface NativeToolsOptions {
  /** Acquired by the authenticated application boundary; never selected by a tool argument. */
  lease(input: {
    tool: NativeToolName;
    callId: string;
    signal?: AbortSignal;
  }): WorkspaceFileExecLease | Promise<WorkspaceFileExecLease>;
  operations?: readonly NativeToolName[];
  /** Evaluated for the current bound Session; defaults to no pixel disclosure. */
  images?: boolean | (() => boolean);
}
const pathSchema = Type.String({
  minLength: 1,
  description:
    'File path relative to the authorized working directory, or an absolute path within its scope.',
});
const versionSchema = Type.String({
  minLength: 1,
  description: 'Exact content version returned by file_read. A mismatch rejects the change.',
});
const schemas = {
  exec: Type.Object(
    {
      command: Type.String({
        minLength: 1,
        description: 'Shell command to execute in the authorized environment.',
      }),
      cwd: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'Working directory within the authorized scope.',
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: 'Timeout in milliseconds, bounded by the environment policy.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
  file_read: Type.Object(
    {
      path: pathSchema,
      offset: Type.Optional(
        Type.Integer({ minimum: 1, description: 'First line to read, starting at 1.' }),
      ),
      limit: Type.Optional(
        Type.Integer({ minimum: 1, description: 'Maximum number of lines to return.' }),
      ),
    },
    { additionalProperties: false },
  ),
  file_write: Type.Object(
    {
      path: pathSchema,
      content: Type.String({ description: 'Complete UTF-8 content to create or replace.' }),
      expectedVersion: Type.Optional(
        Type.Union([
          versionSchema,
          Type.Null({ description: 'Create only; reject an existing target.' }),
        ]),
      ),
    },
    { additionalProperties: false },
  ),
  file_edit: Type.Object(
    {
      path: pathSchema,
      edits: Type.Array(
        Type.Object(
          {
            oldText: Type.String({
              minLength: 1,
              description:
                'Exact text that occurs once in the original file. Edits must not overlap.',
            }),
            newText: Type.String({ description: 'Replacement text.' }),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 100 },
      ),
      expectedVersion: Type.Optional(versionSchema),
    },
    { additionalProperties: false },
  ),
};
const descriptions: Record<NativeToolName, string> = {
  exec: 'Run one host shell command as the current OS user with the host process environment and permissions. The cwd selects its initial directory only; the command may access other user-readable files, processes, and network. File-tool path/access policies do not confine shell commands. Only the direct child process is observed. Output is bounded; cancellation, timeout, or uncertain effects require reconciliation before retry.',
  file_read:
    'Read a UTF-8 file by line range, or a supported image, within the authorized file scope. Returns its content version and explicit coverage. Use nextOffset to continue a truncated text read. This tool reads filesystem paths only.',
  file_write:
    'Create or replace one UTF-8 file within the authorized scope. Provide expectedVersion to detect a changed base, or null to create only. Replacement is atomic, but a version check cannot exclude external writers. Inspect the effect receipt before retrying.',
  file_edit:
    'Edit one UTF-8 file by exact text replacement. Each oldText must occur once in the original file; edits must not overlap. Read the file first and pass its returned version as expectedVersion to detect changes. Preserves the BOM and unchanged line endings. Returns the new version and changed line ranges. Inspect the effect receipt before retrying an uncertain write.',
};

/** The execution boundary must retain toolResult when normalizing a failed tool call. */
export class NativeToolExecutionError extends Error {
  readonly code: string;
  readonly result: WorkspaceFileExecResult;
  readonly toolResult: AgentToolResult<WorkspaceFileExecResult>;
  constructor(toolResult: AgentToolResult<WorkspaceFileExecResult>) {
    super(
      toolResult.details.error?.message ?? `Native tool returned ${toolResult.details.status}.`,
    );
    this.name = 'NativeToolExecutionError';
    this.result = toolResult.details;
    this.code = toolResult.details.error?.code ?? 'NATIVE_TOOL_FAILED';
    this.toolResult = Object.freeze({
      ...toolResult,
      content: Object.freeze(toolResult.content.map((part) => Object.freeze({ ...part }))),
    }) as unknown as AgentToolResult<WorkspaceFileExecResult>;
    Object.freeze(this);
  }
}
/** Shape alone is insufficient: only this service can attest the retained failure result. */
export function nativeToolFailureResult(
  error: unknown,
  service: WorkspaceFileExecServicePort,
): AgentToolResult<WorkspaceFileExecResult> | undefined {
  return error instanceof NativeToolExecutionError &&
    error.toolResult.details === error.result &&
    service.verifyResult(error.result)
    ? error.toolResult
    : undefined;
}
export const NATIVE_RESULT_SCHEMA = 'miao.file-exec.result/1' as const;
export function nativeToolVersion(name: NativeToolName) {
  return {
    id: `miao.native.${name}`,
    contractVersion: 1,
    implementationVersion: 1,
    resultSchemaId: NATIVE_RESULT_SCHEMA,
    resultVersion: 1,
  } as const;
}
export interface NativeResultExpectation extends ToolResultAuthorityContext {
  binding: RunBinding;
  generation: ProcessGeneration;
}
function resultMatches(
  result: WorkspaceFileExecResult,
  expected: NativeResultExpectation,
): boolean {
  return (
    result.tool === expected.toolName &&
    result.callId === expected.toolCallId &&
    result.receipt.id === expected.toolCallId &&
    result.generation === expected.generation &&
    result.subject.binding !== undefined &&
    digest(result.subject.binding) === digest(expected.binding)
  );
}
/** The authority is injected by composition; a payload shape or class name is never sufficient. */
export function createNativeToolResultAuthority(
  service: WorkspaceFileExecServicePort,
  expectation: () => { binding: RunBinding; generation: ProcessGeneration },
): ToolResultAuthority {
  const retain = (
    value: AgentToolResult,
    call: ToolResultAuthorityContext,
  ): AgentToolResult | undefined => {
    const result = value.details;
    if (!service.verifyResult(result)) return undefined;
    try {
      return resultMatches(result, { ...call, ...expectation() }) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    retainResult: retain,
    retainFailure: (error, call) => {
      const retained = nativeToolFailureResult(error, service);
      return retained ? retain(retained, call) : undefined;
    },
  };
}

/** Continuation notice for a partial file read. */
function pageNotice(
  value: Extract<NonNullable<WorkspaceFileExecResult['value']>, { kind: 'text' }>,
): string {
  if (value.truncated)
    return value.nextOffset === undefined
      ? `[Line ${value.lastLine} is longer than the read limit. Read a narrower range.]`
      : `[Showing lines ${value.firstLine}-${value.lastLine} of ${value.totalLines}. Use offset=${value.nextOffset} to continue.]`;
  return value.totalLines > value.lastLine
    ? `[${value.totalLines - value.lastLine} more lines in file. Use offset=${value.lastLine + 1} to continue.]`
    : '';
}

/**
 * What the model reads.
 *
 * A read answers with the file's text and, when there is more, one line saying how to continue —
 * the receipt stays in `details`, where the Host and the UI can audit it without it becoming the
 * bulk of every read. A failed operation says what went wrong and under which code.
 */
/** file_write and file_edit take this exact string as expectedVersion. */
const versionLine = (version: string | undefined) => (version ? `\n[version: ${version}]` : '');

function present(
  result: WorkspaceFileExecResult,
  requested: string,
  images: boolean,
): AgentToolResult<WorkspaceFileExecResult> {
  const content: AgentToolResult['content'] = [];
  const value = result.value;
  if (result.status !== 'returned' || !value) {
    const error = result.error;
    // A command that timed out or exited non-zero still printed something, and that output is what
    // the failure is diagnosed from. Reporting only the error hid the evidence the Agent needed.
    const output = value?.kind === 'exec' && value.output ? value.output : '';
    content.push({
      type: 'text',
      text: [
        error
          ? `${error.code}: ${error.message}`
          : `The file operation did not complete (${result.status}).`,
        ...(output ? ['', 'Output:', output] : []),
      ].join('\n'),
    });
  } else if (value.kind === 'image') {
    const { data, ...metadata } = value;
    content.push({
      type: 'text',
      text: JSON.stringify({ ...metadata, pixelsIncluded: images }),
    });
    if (images) content.push({ type: 'image', data, mimeType: value.mimeType });
  } else if (value.kind === 'text') {
    const notice = pageNotice(value);
    content.push({
      type: 'text',
      text: (notice ? `${value.text}\n\n${notice}` : value.text) + versionLine(value.version),
    });
  } else if (value.kind !== 'exec' && value.changed) {
    content.push({
      type: 'text',
      text:
        (value.kind === 'edit'
          ? `Successfully replaced ${value.edits ?? 0} block(s) in ${requested}.`
          : `Successfully wrote to ${requested}.`) + versionLine(value.version),
    });
  } else if (value.kind !== 'exec') {
    content.push({ type: 'text', text: `${requested} already had exactly that content.` });
  } else {
    content.push({ type: 'text', text: value.output });
  }
  // The verified receipt and its model-facing presentation are one retained result.
  // Hooks receive this envelope too, so protect it from in-place normalization.
  return Object.freeze({
    content: Object.freeze(content.map((part) => Object.freeze(part))),
    details: result,
  }) as unknown as AgentToolResult<WorkspaceFileExecResult>;
}

/** Thin model adapters. All execution, authority and resource lifecycle remain in WorkspaceFileExecService. */
export function createNativeTools(
  service: WorkspaceFileExecServicePort,
  options: NativeToolsOptions,
): AgentTool[] {
  const names = options.operations ?? NATIVE_TOOL_NAMES;
  if (
    new Set(names).size !== names.length ||
    names.some((name) => !NATIVE_TOOL_NAMES.includes(name))
  )
    throw new Error(
      'NATIVE_TOOL_CONFIGURATION_INVALID: Native tool names must be unique and supported.',
    );
  return names.map((name) => ({
    name,
    label: name,
    description: descriptions[name],
    parameters: schemas[name],
    executionMode: name === 'file_read' ? ('parallel' as const) : ('sequential' as const),
    replay: name === 'file_read' ? ('safe' as const) : ('never' as const),
    execute: async (
      callId: string,
      parameters: unknown,
      signal?: AbortSignal,
      onUpdate?: (result: AgentToolResult) => void,
    ) => {
      signal?.throwIfAborted();
      if (!callId || callId.length > 200) throw new Error('NATIVE_TOOL_CALL_ID_INVALID');
      const lease = await options.lease({ tool: name, callId, signal });
      const invocation = {
        operationId: 'native_' + digest({ leaseId: lease.id, callId }),
        callId,
        signal,
        onOutput: onUpdate
          ? (update: { stream: 'stdout' | 'stderr'; text: string; bytes: number }) => {
              onUpdate({
                content: [{ type: 'text', text: update.text }],
                details: { stream: update.stream, bytes: update.bytes, pending: true },
              });
            }
          : undefined,
      };
      const result =
        name === 'exec'
          ? await lease.exec(parameters as WorkspaceFileExecExecInput, invocation)
          : name === 'file_read'
            ? await lease.read(parameters as WorkspaceFileExecReadInput, invocation)
            : name === 'file_write'
              ? await lease.write(parameters as WorkspaceFileExecWriteInput, invocation)
              : await lease.edit(parameters as WorkspaceFileExecEditInput, invocation);
      if (!service.verifyResult(result))
        throw new Error(
          'NATIVE_TOOL_RESULT_UNTRUSTED: The File/Exec service did not issue this result.',
        );
      const presented = present(
        result,
        (parameters as { path?: string }).path ?? '',
        typeof options.images === 'function' ? options.images() === true : options.images === true,
      );
      if (result.status !== 'returned') throw new NativeToolExecutionError(presented);
      return presented;
    },
  }));
}
export { NATIVE_TOOL_NAMES } from '../contracts/file-exec';
export type { NativeToolName } from '../contracts/file-exec';
