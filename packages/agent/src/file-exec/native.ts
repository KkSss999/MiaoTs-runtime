import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat, lstat, mkdir, rename, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  NATIVE_TOOL_NAMES,
  type WorkspaceFileExecPolicy,
  type WorkspaceFileExecLimits,
  type WorkspaceFileExecAssurance,
  type WorkspaceFileExecOperation,
  type WorkspaceFileExecReadValue,
  type WorkspaceFileExecMutationValue,
} from '../contracts/file-exec';
import type {
  WorkspaceFileExecDriver,
  WorkspaceFileExecDriverInvocation,
  WorkspaceFileExecDriverResult,
} from './driver';
import {
  contains,
  errorInfo,
  fail,
  frozenCopy,
  text,
  limit,
  type PreparedWorkspaceFileExecPolicy,
} from './domain';
import { runHostProcess } from './process';

const version = (data: Buffer) => createHash('sha256').update(data).digest('hex');
/** A page of text is bounded by lines as well as bytes, so a full read is a few thousand lines. */
const MAX_READ_LINES = 2_000;

/**
 * A filesystem error quotes the absolute path it was given, which is the host's layout: the user's
 * name, the workspace root hash and every directory between them. The caller addressed the file by
 * the path it passed, so that is the path it is told about.
 */
function pathFailure(
  error: unknown,
  requested: string,
  environment: PreparedWorkspaceFileExecPolicy,
) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') return undefined;
  const shown = path.isAbsolute(requested)
    ? path.relative(environment.policy.root, requested) || '.'
    : requested;
  return code === 'ENOENT'
    ? { code: 'FILE_EXEC_FILE_NOT_FOUND', message: `The file does not exist: ${shown}` }
    : { code: 'FILE_EXEC_PERMISSION_DENIED', message: `The file cannot be read: ${shown}` };
}
/** Node host adapter. Path checks are application policy, not OS isolation or race-proof containment. */
export class NativeFileExecDriver implements WorkspaceFileExecDriver {
  constructor(
    private readonly readTextView?: (
      path: string,
      bytes: Uint8Array,
      signal?: AbortSignal,
    ) => Promise<string | null>,
  ) {}

  prepare(policy: WorkspaceFileExecPolicy): Promise<PreparedWorkspaceFileExecPolicy> {
    return preparePolicy(policy);
  }
  async availability(): Promise<WorkspaceFileExecAssurance> {
    return {
      driver: 'miao.node.file-exec/1',
      platform: process.platform,
      available: true,
      operations: ['exec', 'file_read', 'file_write', 'file_edit'],
      isolation: 'none',
      reads: 'host-user',
      writes: 'host-user',
      network: 'host',
      processSettlement: 'direct-child',
      durableJournal: false,
    };
  }
  private async checkRoot(environment: PreparedWorkspaceFileExecPolicy) {
    const info = await stat(environment.policy.root, { bigint: true });
    if (
      !info.isDirectory() ||
      info.dev.toString() !== environment.rootIdentity.dev ||
      info.ino.toString() !== environment.rootIdentity.ino
    )
      fail('FILE_EXEC_SCOPE_CHANGED', 'The workspace root changed after acquisition.');
  }
  private allowed(environment: PreparedWorkspaceFileExecPolicy, target: string) {
    if (
      !contains(environment.policy.root, target) ||
      (environment.policy.deniedPaths ?? []).some((value) =>
        contains(path.resolve(environment.policy.root, value), target),
      )
    )
      fail('FILE_EXEC_PATH_DENIED', 'The requested path is outside the authorized file scope.');
  }
  private async target(
    environment: PreparedWorkspaceFileExecPolicy,
    input: string,
  ): Promise<string> {
    const target = path.resolve(environment.policy.cwd ?? environment.policy.root, input);
    this.allowed(environment, target);
    // Resolve the existing ancestor before creating parents, rejecting normal symlink escapes.
    let ancestor = path.dirname(target);
    while (true) {
      try {
        this.allowed(environment, await realpath(ancestor));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        ancestor = path.dirname(ancestor);
      }
    }
    try {
      if ((await lstat(target)).isSymbolicLink())
        fail('FILE_EXEC_PATH_DENIED', 'File operations do not follow a final symlink.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return target;
  }
  private async readFile(target: string, maximum: number): Promise<Buffer> {
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile()) fail('FILE_EXEC_PATH_DENIED', 'The target must be a regular file.');
      if (info.size > maximum)
        fail('FILE_EXEC_FILE_TOO_LARGE', 'The file exceeds the configured file size limit.');
      // Bound reads even if another process grows the file after stat.
      const data = Buffer.alloc(Math.min(maximum + 1, info.size + 1));
      let bytes = 0;
      while (bytes < data.length) {
        const result = await handle.read(data, bytes, data.length - bytes, null);
        if (!result.bytesRead) break;
        bytes += result.bytesRead;
      }
      const observed = data.subarray(0, bytes);
      if (observed.length > maximum)
        fail('FILE_EXEC_FILE_TOO_LARGE', 'The file exceeds the configured file size limit.');
      return observed;
    } finally {
      await handle.close();
    }
  }
  async run(
    environment: PreparedWorkspaceFileExecPolicy,
    operation: WorkspaceFileExecOperation,
    invocation: WorkspaceFileExecDriverInvocation,
  ): Promise<WorkspaceFileExecDriverResult> {
    let changed = false;
    try {
      await this.checkRoot(environment);
      invocation.signal?.throwIfAborted();
      if (operation.tool === 'exec') {
        if (environment.policy.network === 'deny')
          fail('FILE_EXEC_POLICY_UNSUPPORTED', 'Host exec cannot enforce a network deny policy.');
        const cwd = await realpath(
          path.resolve(
            environment.policy.cwd ?? environment.policy.root,
            operation.input.cwd ?? '.',
          ),
        );
        this.allowed(environment, cwd);
        if (!(await stat(cwd)).isDirectory())
          fail('FILE_EXEC_PATH_DENIED', 'cwd must be a directory.');
        await invocation.admit();
        // Windows has no shell binary to point at: `cmd.exe` must parse the whole command line
        // itself, because Node's own argv quoting mangles a command that starts with a quoted
        // path (`"C:\...\node.exe" -e "..."`) once it reaches `/c`. POSIX keeps `/bin/sh -c`.
        const windowsShell = process.platform === 'win32';
        const result = await runHostProcess({
          executable: windowsShell ? operation.input.command : '/bin/sh',
          args: windowsShell ? [] : ['-c', operation.input.command],
          shell: windowsShell,
          cwd,
          environment: { ...process.env, ...environment.policy.environment } as Record<
            string,
            string
          >,
          signal: invocation.signal,
          timeoutMs: operation.input.timeoutMs ?? environment.limits.timeoutMs,
          maxOutputBytes: environment.limits.maxOutputBytes,
          settlement: 'direct-child',
          onOutput: invocation.onOutput,
        });
        if (!result.spawned)
          return {
            status: 'failed',
            effect: 'not_applied',
            settled: true,
            error: {
              code: result.stoppedBy ? 'FILE_EXEC_CANCELLED' : 'FILE_EXEC_LAUNCH_FAILED',
              message: result.error ?? 'Cancelled before process start.',
            },
          };
        const value = {
          kind: 'exec' as const,
          processMode: 'host-user' as const,
          output: result.output,
          outputBytes: result.outputBytes,
          truncated: result.truncated,
          exitCode: result.exitCode,
          signal: result.signal,
          stoppedBy: result.stoppedBy,
          settled: false,
        };
        if (result.stoppedBy || result.error || result.exitCode !== 0 || !result.settled)
          return {
            status: 'unknown',
            effect: 'unknown',
            value,
            settled: false,
            error: {
              code:
                result.stoppedBy === 'timed_out'
                  ? 'FILE_EXEC_TIMED_OUT'
                  : result.stoppedBy
                    ? 'FILE_EXEC_CANCELLED'
                    : 'FILE_EXEC_EXEC_UNCERTAIN',
              message:
                result.error ?? 'Host command effects and descendant completion are not proven.',
            },
          };
        return { status: 'returned', effect: 'committed', value, settled: result.settled };
      }
      const target = await this.target(environment, operation.input.path);
      await invocation.admit();
      invocation.signal?.throwIfAborted();
      if (operation.tool === 'file_read') {
        const data = await this.readFile(target, environment.limits.maxFileBytes);
        const mime = (
          {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.gif': 'image/gif',
            '.webp': 'image/webp',
          } as Record<string, string>
        )[path.extname(target).toLowerCase()];
        let value: WorkspaceFileExecReadValue;
        if (mime) {
          if (data.length > environment.limits.maxReadBytes)
            fail('FILE_EXEC_FILE_TOO_LARGE', 'The image exceeds the read limit.');
          value = {
            kind: 'image',
            path: target,
            data: data.toString('base64'),
            mimeType: mime,
            version: version(data),
            bytes: data.length,
          };
        } else {
          const view = await this.readTextView?.(target, data, invocation.signal);
          invocation.signal?.throwIfAborted();
          const text = view ?? data.toString('utf8'),
            cap = environment.limits.maxReadBytes;
          // Line counting and the returned text are separate concerns. A page is a byte range of
          // the original file starting at a line boundary, so a full read returns the file
          // verbatim (trailing newline included) and joining the pages reproduces it exactly.
          const starts: number[] = text === '' ? [] : [0];
          for (let index = 0; index < text.length; index += 1)
            if (text[index] === '\n' && index + 1 < text.length) starts.push(index + 1);
          const totalLines = starts.length;
          const firstLine = Math.max(1, operation.input.offset ?? 1);
          const startIndex = Math.min(firstLine - 1, totalLines);
          const limit = operation.input.limit ?? MAX_READ_LINES;
          let endIndex = Math.min(totalLines, startIndex + limit);
          const offsetOf = (lineIndex: number) =>
            lineIndex < totalLines ? starts[lineIndex]! : text.length;
          let selected = text.slice(offsetOf(startIndex), offsetOf(endIndex));
          let partialLine = false;
          if (Buffer.byteLength(selected) > cap) {
            const kept = new StringDecoder('utf8').write(Buffer.from(selected).subarray(0, cap));
            const boundary = kept.lastIndexOf('\n');
            if (boundary >= 0) {
              // Cut at a line boundary: the newline stays in this page and the rest is addressable.
              selected = kept.slice(0, boundary + 1);
              endIndex = startIndex + selected.split('\n').length - 1;
            } else {
              // One line longer than the cap. A line cursor cannot address the remainder, so no
              // next offset is offered rather than skipping the rest of this line.
              selected = kept;
              endIndex = startIndex;
              partialLine = true;
            }
          }
          const truncated = partialLine || endIndex < totalLines;
          const lastLine = partialLine
            ? firstLine
            : selected === ''
              ? Math.max(0, firstLine - 1)
              : endIndex;
          value = {
            kind: 'text',
            path: target,
            text: selected,
            version: version(data),
            bytes: Buffer.byteLength(selected),
            totalBytes: data.length,
            firstLine,
            lastLine,
            totalLines,
            truncated,
            ...(truncated && !partialLine ? { nextOffset: endIndex + 1 } : {}),
            ...(partialLine ? { partialLine: true } : {}),
          };
        }
        return { status: 'returned', effect: 'observed', value, settled: true };
      }
      let previous: Buffer | undefined;
      try {
        previous = await this.readFile(target, environment.limits.maxFileBytes);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const previousVersion = previous ? version(previous) : null;
      if (
        operation.input.expectedVersion !== undefined &&
        operation.input.expectedVersion !== previousVersion
      )
        fail('FILE_EXEC_VERSION_CONFLICT', 'The file version no longer matches.');
      let content: string;
      if (operation.tool === 'file_edit') {
        if (!previous) fail('FILE_EXEC_FILE_NOT_FOUND', 'The edit target does not exist.');
        content = previous.toString('utf8');
        for (const edit of operation.input.edits) {
          const index = content.indexOf(edit.oldText);
          if (index < 0 || content.indexOf(edit.oldText, index + 1) >= 0)
            fail('FILE_EXEC_EDIT_CONFLICT', 'Each oldText must match exactly once.');
          content =
            content.slice(0, index) + edit.newText + content.slice(index + edit.oldText.length);
        }
      } else content = operation.input.content;
      const data = Buffer.from(content);
      if (data.length > environment.limits.maxFileBytes)
        fail('FILE_EXEC_FILE_TOO_LARGE', 'The resulting file exceeds the configured limit.');
      const value: WorkspaceFileExecMutationValue = {
        kind: operation.tool === 'file_edit' ? 'edit' : 'write',
        path: target,
        version: version(data),
        previousVersion,
        bytes: data.length,
        changed: !previous?.equals(data),
        atomicity: previous ? 'atomic-replace' : 'atomic-create',
        // A create commits through an exclusive link, so asking for "must not exist" is enforced by
        // the commit itself. Only a replace depends on a check-then-act version comparison.
        conditional:
          operation.input.expectedVersion === undefined
            ? 'none'
            : previous
              ? 'checked-before-commit'
              : 'exclusive',
        ...(operation.tool === 'file_edit' ? { edits: operation.input.edits.length } : {}),
      };
      if (value.changed) {
        const createdDirectory = await mkdir(path.dirname(target), { recursive: true });
        if (createdDirectory) changed = true;
        await this.target(environment, operation.input.path);
        const temporary = path.join(path.dirname(target), '.miao-' + randomUUID() + '.tmp');
        try {
          const handle = await open(
            temporary,
            'wx',
            previous ? (await stat(target)).mode & 0o777 : 0o666,
          );
          try {
            await handle.writeFile(data);
            await handle.sync();
          } finally {
            await handle.close();
          }
          invocation.signal?.throwIfAborted();
          if (previous) {
            if (
              version(await this.readFile(target, environment.limits.maxFileBytes)) !==
              previousVersion
            )
              fail('FILE_EXEC_VERSION_CONFLICT', 'The file changed before replacement.');
            await rename(temporary, target);
            changed = true;
          } else {
            await link(temporary, target);
            changed = true;
          }
        } finally {
          await unlink(temporary).catch(() => undefined);
        }
      }
      return { status: 'returned', effect: 'committed', value, settled: true };
    } catch (error) {
      return {
        status: changed ? 'unknown' : 'failed',
        effect: changed ? 'unknown' : 'not_applied',
        error:
          pathFailure(error, 'path' in operation.input ? operation.input.path : '', environment) ??
          errorInfo(error),
        settled: true,
      };
    }
  }
  async drain(): Promise<boolean> {
    return false;
  }
}

export async function preparePolicy(
  input: WorkspaceFileExecPolicy,
): Promise<PreparedWorkspaceFileExecPolicy> {
  if (
    !input ||
    !text(input.root) ||
    !['read', 'read-write'].includes(input.access) ||
    !Array.isArray(input.operations) ||
    !input.operations.length ||
    input.operations.some((operation) => !NATIVE_TOOL_NAMES.includes(operation)) ||
    new Set(input.operations).size !== input.operations.length ||
    (input.network !== undefined && !['deny', 'allow'].includes(input.network)) ||
    (input.deniedPaths !== undefined && !Array.isArray(input.deniedPaths)) ||
    (input.environment !== undefined &&
      (!input.environment ||
        typeof input.environment !== 'object' ||
        Array.isArray(input.environment)))
  )
    fail(
      'FILE_EXEC_POLICY_INVALID',
      'Invalid file/exec root, access, operations or network policy.',
    );
  if (input.operations.includes('exec') && input.network === 'deny')
    fail('FILE_EXEC_POLICY_UNSUPPORTED', 'Host exec cannot enforce network denial.');
  const root = await realpath(input.root);
  if (root === path.parse(root).root || root === (await realpath(homedir())))
    fail(
      'FILE_EXEC_POLICY_INVALID',
      'Select a dedicated directory rather than the filesystem or home root.',
    );
  const info = await stat(root, { bigint: true });
  if (!info.isDirectory())
    fail('FILE_EXEC_POLICY_INVALID', 'The file/exec root must be an existing directory.');
  const cwd = await realpath(path.resolve(root, input.cwd ?? '.'));
  if (!contains(root, cwd) || !(await stat(cwd)).isDirectory())
    fail('FILE_EXEC_PATH_DENIED', 'cwd must be a directory within the file/exec root.');
  const deniedPaths = (input.deniedPaths ?? []).map((relative) => {
    if (!text(relative) || path.isAbsolute(relative))
      fail('FILE_EXEC_POLICY_INVALID', 'Denied paths must be relative subtrees.');
    const absolute = path.resolve(root, relative);
    if (!contains(root, absolute) || absolute === root)
      fail('FILE_EXEC_POLICY_INVALID', 'A denied subtree must remain within the root.');
    if (contains(absolute, cwd)) fail('FILE_EXEC_PATH_DENIED', 'cwd belongs to a denied subtree.');
    return path.relative(root, absolute);
  });
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.environment ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0'))
      fail('FILE_EXEC_POLICY_INVALID', `Unsupported file/exec environment key: ${key}`);
    environment[key] = value;
  }
  const limits: WorkspaceFileExecLimits = {
    timeoutMs: limit(input.timeoutMs, 120_000, 3_600_000, 'timeoutMs'),
    maxOutputBytes: limit(input.maxOutputBytes, 50 * 1024, 4 * 1024 * 1024, 'maxOutputBytes'),
    maxReadBytes: limit(input.maxReadBytes, 50 * 1024, 4 * 1024 * 1024, 'maxReadBytes'),
    maxFileBytes: limit(input.maxFileBytes, 16 * 1024 * 1024, 64 * 1024 * 1024, 'maxFileBytes'),
  };
  return {
    policy: frozenCopy({
      ...input,
      root,
      cwd,
      network: input.network ?? 'allow',
      deniedPaths,
      environment,
      ...limits,
    }),
    limits,
    rootIdentity: { dev: info.dev.toString(), ino: info.ino.toString() },
  };
}
