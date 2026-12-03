import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { WorkspaceFileExecOutputUpdate } from '../contracts/file-exec';

export interface HostProcessInput {
  operationId?: string;
  executable: string;
  args: string[];
  cwd: string;
  environment: Record<string, string>;
  input?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  maxOutputBytes: number;
  /** Trusted launcher mode; descendants require a separate containment proof. */
  settlement?: 'direct-child';
  /** Windows only: the executable is a shell command line that `cmd.exe` must parse itself. */
  shell?: boolean;
  onOutput?(update: WorkspaceFileExecOutputUpdate): void;
}
export interface HostProcessResult {
  spawned: boolean;
  output: string;
  stdout: string;
  stderr: string;
  outputBytes: number;
  truncated: boolean;
  exitCode: number | null;
  signal: string | null;
  stoppedBy?: 'cancelled' | 'timed_out';
  terminatedDescendants: boolean;
  settled: boolean;
  error?: string;
}

/** Observes the direct child only. Descendant lifetime is not contained or proven. */
export function runHostProcess(input: HostProcessInput): Promise<HostProcessResult> {
  if (input.signal?.aborted)
    return Promise.resolve({
      spawned: false,
      output: '',
      stdout: '',
      stderr: '',
      outputBytes: 0,
      truncated: false,
      exitCode: null,
      signal: null,
      stoppedBy: 'cancelled',
      terminatedDescendants: false,
      settled: true,
    });
  return new Promise((resolve) => {
    let spawned = false,
      finishing = false,
      completed = false,
      terminatedDescendants = false,
      exited = false;
    let exitCode: number | null = null,
      exitSignal: string | null = null,
      error: string | undefined;
    let stoppedBy: 'cancelled' | 'timed_out' | undefined;
    let tail = Buffer.alloc(0),
      stdout = Buffer.alloc(0),
      stderr = Buffer.alloc(0),
      outputBytes = 0,
      truncated = false;
    let deadline: ReturnType<typeof setTimeout> | undefined,
      force: ReturnType<typeof setTimeout> | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const child = spawn(input.executable, input.args, {
      cwd: input.cwd,
      env: input.environment,
      detached: false,
      ...(input.shell ? { shell: true } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    const kill = (signal: NodeJS.Signals) => {
      if (!exited) child.kill(signal);
    };
    const finish = async () => {
      if (finishing || completed) return;
      finishing = true;
      if (deadline) clearTimeout(deadline);
      const settled = !spawned || exited;
      completed = true;
      if (force) clearTimeout(force);
      if (escalation) clearTimeout(escalation);
      input.signal?.removeEventListener('abort', abort);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        spawned,
        output: tail.toString('utf8'),
        stdout: stdout.toString('utf8'),
        stderr: stderr.toString('utf8'),
        outputBytes,
        truncated,
        exitCode,
        signal: exitSignal,
        ...(stoppedBy ? { stoppedBy } : {}),
        terminatedDescendants,
        settled,
        ...(error ? { error } : {}),
      });
    };
    const stop = (reason: 'cancelled' | 'timed_out') => {
      if (completed || finishing) return;
      stoppedBy ??= reason;
      kill('SIGTERM');
      escalation ??= setTimeout(() => kill('SIGKILL'), 150);
      force ??= setTimeout(() => {
        kill('SIGKILL');
        void finish();
      }, 1000);
    };
    const abort = () => stop('cancelled');
    const append = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      if (completed) return;
      outputBytes += chunk.length;
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > input.maxOutputBytes) {
        tail = tail.subarray(tail.length - input.maxOutputBytes);
        truncated = true;
      }
      if (stream === 'stderr') {
        stderr = Buffer.concat([stderr, chunk]);
        if (stderr.length > 8192) stderr = stderr.subarray(stderr.length - 8192);
      }
      if (input.onOutput) {
        const text = decoders[stream].write(chunk);
        if (text)
          try {
            input.onOutput({ stream, text, bytes: chunk.length });
          } catch {
            /* Observers do not own process settlement. */
          }
      }
    };
    child.stdout.on('data', (chunk: Buffer) => append('stdout', chunk));
    child.stderr.on('data', (chunk: Buffer) => append('stderr', chunk));
    child.stdin.on('error', () => {
      /* EPIPE is represented by the observed exit and observed process state. */
    });
    child.on('spawn', () => {
      spawned = true;
      if (input.signal?.aborted) stop('cancelled');
    });
    child.on('error', (failure) => {
      error = failure.message;
      void finish();
    });
    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      // Descendants can hold the inherited pipes open after their parent exits.
      force ??= setTimeout(() => void finish(), 1000);
    });
    child.on('close', (code, signal) => {
      exited = true;
      exitCode ??= code;
      exitSignal ??= signal;
      void finish();
    });
    input.signal?.addEventListener('abort', abort, { once: true });
    if (input.signal?.aborted) abort();
    deadline = setTimeout(() => stop('timed_out'), input.timeoutMs);
    child.stdin.end(input.input);
  });
}
