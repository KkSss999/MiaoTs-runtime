import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WorkspaceFileExecService, NativeFileExecDriver } from '../src/file-exec';
const root = await mkdtemp(path.join(os.tmpdir(), 'miao-platform-'));
const outside = await mkdtemp(path.join(os.tmpdir(), 'miao-outside-'));
const cancelRoot = await mkdtemp(path.join(os.tmpdir(), 'miao-cancel-'));
const results: Array<Record<string, unknown>> = [];
const driver = new NativeFileExecDriver();
async function check(name: string, work: () => Promise<unknown>) {
  const at = Date.now();
  try {
    const evidence = await work();
    results.push({ name, passed: true, evidence, durationMs: Date.now() - at });
    console.log('PASS ' + name);
  } catch (error) {
    results.push({
      name,
      passed: false,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - at,
    });
    console.log('FAIL ' + name + ': ' + String(error));
  }
}
const service = new WorkspaceFileExecService({ driver, authorize: async () => true });
let lease: Awaited<ReturnType<typeof service.acquire>> | undefined;
try {
  await check('node-host-adapter-available', async () => {
    const availability = await driver.availability();
    assert.equal(availability.available, true, availability.reason);
    return availability;
  });
  lease = await service.acquire({
    subject: { id: 'platform-acceptance' },
    capability: { id: 'test-grant', version: 1 },
    generation: 'acceptance',
    policy: {
      root,
      access: 'read-write',
      operations: ['exec', 'file_read', 'file_write', 'file_edit'],
      network: 'allow',
      timeoutMs: 2000,
      maxOutputBytes: 16384,
      maxReadBytes: 65536,
      maxFileBytes: 262144,
    },
  });
  let version = '';
  await check('atomic-file-create-read-edit', async () => {
    const created = await lease!.write(
      { path: 'note.txt', content: 'alpha\r\nbeta\r\n', expectedVersion: null },
      { operationId: 'file-create' },
    );
    assert.equal(created.status, 'returned', created.error?.message);
    assert.equal(created.effect, 'committed');
    const read = await lease!.read({ path: 'note.txt' }, { operationId: 'file-read' });
    assert.equal(read.status, 'returned', read.error?.message);
    assert(read.value?.kind === 'text');
    assert.equal(read.value.text, 'alpha\r\nbeta\r\n');
    version = read.value.version;
    const edited = await lease!.edit(
      {
        path: 'note.txt',
        expectedVersion: version,
        edits: [{ oldText: 'beta', newText: 'gamma' }],
      },
      { operationId: 'file-edit' },
    );
    assert.equal(edited.status, 'returned', edited.error?.message);
    assert.equal(await readFile(path.join(root, 'note.txt'), 'utf8'), 'alpha\r\ngamma\r\n');
    return { created: created.receipt, edited: edited.receipt };
  });
  await check('stale-version-and-duplicate-operation-guard', async () => {
    const stale = await lease!.write(
      { path: 'note.txt', content: 'wrong', expectedVersion: version },
      { operationId: 'stale-write' },
    );
    assert.equal(stale.effect, 'not_applied');
    const first = await lease!.read({ path: 'note.txt' }, { operationId: 'read-once' });
    const replay = await lease!.read({ path: 'note.txt' }, { operationId: 'read-once' });
    assert.equal(replay, first);
    await assert.rejects(
      lease!.read({ path: 'different.txt' }, { operationId: 'read-once' }),
      /CONFLICT/,
    );
    return { effect: stale.effect };
  });
  await check('outside-path-and-symlink-denied', async () => {
    const escaped = await lease!.write(
      { path: path.join(outside, 'escape.txt'), content: 'no' },
      { operationId: 'outside-write' },
    );
    assert.equal(escaped.effect, 'not_applied');
    const { symlink } = await import('node:fs/promises');
    await symlink(outside, path.join(root, 'alias'));
    const linked = await lease!.write(
      { path: 'alias/escape.txt', content: 'no' },
      { operationId: 'symlink-write' },
    );
    assert.equal(linked.effect, 'not_applied');
    await assert.rejects(readFile(path.join(outside, 'escape.txt')));
    return { outside: escaped.status, symlink: linked.status };
  });
  await check('host-user-exec', async () => {
    const value = await lease!.exec({ command: 'printf MIAO_EXEC_OK' }, { operationId: 'exec-ok' });
    assert.equal(value.status, 'returned', value.error?.message);
    assert(value.value?.kind === 'exec');
    assert.equal(value.value.output, 'MIAO_EXEC_OK');
    assert.equal(value.value.processMode, 'host-user');
    return { receipt: value.receipt };
  });
  await check('image-file-read-preserves-pixels', async () => {
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7XcAAAAASUVORK5CYII=',
      'base64',
    );
    await writeFile(path.join(root, 'image.png'), bytes);
    const value = await lease!.read({ path: 'image.png' }, { operationId: 'image-read' });
    assert.equal(value.status, 'returned', value.error?.message);
    assert(value.value?.kind === 'image');
    assert.equal(value.value.data, bytes.toString('base64'));
    assert.equal(value.value.mimeType, 'image/png');
    return { bytes: bytes.length };
  });
  await check('timeout-retains-unknown-effect', async () => {
    const bounded = await service.acquire({
      subject: { id: 'timeout-acceptance' },
      capability: { id: 'timeout-grant', version: 1 },
      generation: 'acceptance',
      policy: {
        root: cancelRoot,
        access: 'read-write',
        operations: ['exec'],
        network: 'allow',
        timeoutMs: 100,
        maxOutputBytes: 1024,
      },
    });
    const value = await bounded.exec(
      { command: 'while :; do :; done' },
      { operationId: 'exec-timeout' },
    );
    assert.equal(value.effect, 'unknown');
    assert.equal(value.error?.code, 'FILE_EXEC_TIMED_OUT');
    assert(value.value?.kind === 'exec');
    assert.equal(value.value.settled, false);
    const released = await bounded.release();
    assert.equal(released.released, false);
    assert.deepEqual(released.unknownOperationIds, ['exec-timeout']);
    return {
      effect: value.effect,
      directChildSettled: value.value.settled,
      released: released.released,
    };
  });
  await check('exec-inherits-host-user-authority', async () => {
    const target = path.join(outside, 'shell-escape.txt');
    await writeFile(target, 'host-fixture');
    const value = await lease!.exec(
      { command: `cat '${target}'` },
      { operationId: 'exec-host-file' },
    );
    assert.equal(value.status, 'returned', value.error?.message);
    assert(value.value?.kind === 'exec');
    assert.match(value.value.output, /host-fixture/);
    return { status: value.status, readOutsideFile: true };
  });
  await check('revocation-blocks-late-call', async () => {
    lease!.revoke('acceptance complete');
    const value = await lease!.read({ path: 'note.txt' }, { operationId: 'late-read' });
    assert.equal(value.effect, 'not_applied');
    assert(service.verifyResult(value));
    assert.equal(service.verifyResult(JSON.parse(JSON.stringify(value))), false);
    return { effect: value.effect };
  });
} catch (error) {
  results.push({ name: 'platform-setup', passed: false, error: String(error) });
  console.log('FAIL platform-setup: ' + String(error));
} finally {
  const close = await service.close();
  console.log('Lease closure:', JSON.stringify(close));
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
  await rm(cancelRoot, { recursive: true, force: true });
}
const reportDir = fileURLToPath(new URL('../../../artifacts/acceptance/', import.meta.url));
await mkdir(reportDir, { recursive: true });
await writeFile(
  path.join(reportDir, 'host-file-exec.json'),
  JSON.stringify({ platform: process.platform, at: new Date().toISOString(), results }, null, 2) +
    '\n',
);
console.log(
  `Platform acceptance: ${results.filter((row) => row.passed).length}/${results.length} passed`,
);
if (results.some((row) => !row.passed)) process.exitCode = 1;
