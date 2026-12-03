import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from './vitest-compat';
import { bindMigrationBackup } from '../src/foundation/storage';
import type { SqliteDatabase } from '../src/foundation/contracts/sqlite';
import { createSqliteAgentPersistence } from '../src/storage/agent-persistence';
import { SessionInputQueue, type InputHost } from '../src/runtime/input-queue';

it('holds an uncertain owner answer after a real process kill without blocking another message', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'miao-owner-crash-'));
  const file = join(directory, 'agent.sqlite');
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/owner-answer-crash-child.ts', import.meta.url)),
      file,
    ],
    {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let diagnostics = '';
  child.stderr?.on('data', (chunk) => {
    diagnostics += String(chunk);
  });
  let database: DatabaseSync | undefined;
  try {
    const inputId = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`child did not reach dispatch: ${diagnostics}`)),
        15000,
      );
      child.on('message', (value) => {
        const message = value as { type?: string; inputId?: string };
        if (message.type === 'answer-dispatched' && message.inputId) {
          clearTimeout(timer);
          resolve(message.inputId);
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`child exited early: ${code ?? signal}\n${diagnostics}`));
      });
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    expect(child.kill('SIGKILL')).toBe(true);
    await exited;
    database = new DatabaseSync(file);
    bindMigrationBackup(database as unknown as SqliteDatabase, {
      backup() {
        const backup = join(directory, `backup-${randomUUID()}.sqlite`);
        database!.prepare('VACUUM INTO ?').run(backup);
        return backup;
      },
    });
    const persistence = createSqliteAgentPersistence(
      database as unknown as SqliteDatabase,
      new Uint8Array(32).fill(9),
    );
    const prompt = vi.fn(async () => {});
    const host: InputHost = {
      state: () => ({ running: false, writeInFlight: false, runId: null }),
      load: (session) => persistence.sessions.loadInputJournal!(session),
      save: (session, journal) => persistence.sessions.saveInputJournal!(session, journal),
      prompt,
      accepted: () => false,
      steer: () => {},
      replaceSteers: () => {},
      clear: () => {},
      abort: async () => {},
      idle: async () => {},
      changed: () => {},
      delivered: () => {},
      validate: () => {},
    };
    const queue = new SessionInputQueue(host);
    const original = {
      sessionId: 'session',
      requestId: 'answer-request',
      mode: 'steer' as const,
      text: 'answer',
    };
    const ownerAnswer = {
      kind: 'owner-answer' as const,
      requestId: 'question',
      toolCallId: 'call',
    };
    await expect(queue.send(original, 'owner', undefined, { ownerAnswer })).rejects.toMatchObject({
      code: 'OWNER_ANSWER_DELIVERY_UNKNOWN',
    });
    expect((await queue.snapshot('session')).heldOwnerAnswers?.[inputId]).toMatchObject({
      ownerAnswer,
    });
    await queue.send({ sessionId: 'session', requestId: 'next', mode: 'queue', text: 'Continue' });
    expect(prompt).toHaveBeenCalledOnce();
    expect((await queue.snapshot('session')).heldOwnerAnswers?.[inputId]).toMatchObject({
      ownerAnswer,
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (database?.isOpen) database.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20000);
