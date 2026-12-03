import { afterEach, describe, expect, it } from './vitest-compat';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { WorkspaceFileExecService } from '../src/file-exec/service';
import { NativeFileExecDriver } from '../src/file-exec/native';
import type { WorkspaceFileExecPolicy } from '../src/contracts/file-exec';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function setup(
  overrides: Partial<WorkspaceFileExecPolicy> = {},
  authorize = () => true,
  driver?: NativeFileExecDriver,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'miao-node-file-'));
  roots.push(root);
  const service = new WorkspaceFileExecService({ authorize, driver });
  const lease = await service.acquire({
    subject: { id: 'test' },
    capability: { id: 'native', version: 1 },
    generation: 1,
    policy: {
      root,
      operations: ['file_read', 'file_write', 'file_edit', 'exec'],
      access: 'read-write',
      ...overrides,
    },
  });
  return { root, service, lease };
}

describe('Node file and host exec adapter', () => {
  it('paginates a host text view and keeps the source bytes as its version', async () => {
    const bytes = Buffer.from([1, 2, 3]);
    const driver = new NativeFileExecDriver(async (file, original) => {
      expect(path.basename(file)).toBe('source.docx');
      expect(Buffer.from(original)).toEqual(bytes);
      return 'first\nsecond\n';
    });
    const { root, lease } = await setup({}, () => true, driver);
    const file = path.join(root, 'source.docx');
    await writeFile(file, bytes);
    const result = await lease.read(
      { path: 'source.docx', limit: 1 },
      { operationId: 'text-view' },
    );
    expect(result).toMatchObject({
      status: 'returned',
      value: {
        text: 'first\n',
        nextOffset: 2,
        version: createHash('sha256').update(bytes).digest('hex'),
      },
    });
    expect(await readFile(file)).toEqual(bytes);
  });
  it('advertises host user authority without OS isolation', async () => {
    expect(await new NativeFileExecDriver().availability()).toMatchObject({
      available: true,
      isolation: 'none',
      reads: 'host-user',
      writes: 'host-user',
      network: 'host',
      processSettlement: 'direct-child',
    });
  });
  it('atomically creates, version-checks and edits without replaying operation IDs', async () => {
    const { root, lease, service } = await setup();
    const created = await lease.write(
      { path: 'nested/a.txt', content: 'hello', expectedVersion: null },
      { operationId: 'create' },
    );
    expect(created).toMatchObject({
      status: 'returned',
      effect: 'committed',
      value: { changed: true, atomicity: 'atomic-create', conditional: 'exclusive' },
    });
    expect(service.verifyResult(created)).toBe(true);
    expect(service.verifyResult(JSON.parse(JSON.stringify(created)))).toBe(false);
    const repeated = await lease.write(
      { path: 'nested/a.txt', content: 'hello', expectedVersion: null },
      { operationId: 'create' },
    );
    expect(repeated).toBe(created);
    const conflict = await lease.write(
      { path: 'nested/a.txt', content: 'different', expectedVersion: 'wrong' },
      { operationId: 'conflict' },
    );
    expect(conflict).toMatchObject({
      status: 'failed',
      effect: 'not_applied',
      error: { code: 'FILE_EXEC_VERSION_CONFLICT' },
    });
    const edited = await lease.edit(
      {
        path: 'nested/a.txt',
        edits: [{ oldText: 'hello', newText: 'world' }],
        expectedVersion: created.value!.version,
      },
      { operationId: 'edit' },
    );
    expect(edited).toMatchObject({
      status: 'returned',
      value: { atomicity: 'atomic-replace', edits: 1 },
    });
    expect(await readFile(path.join(root, 'nested/a.txt'), 'utf8')).toBe('world');
  });
  it('lets only one independent writer create the same file', async () => {
    const { root } = await setup();
    const services = Array.from(
      { length: 8 },
      () => new WorkspaceFileExecService({ authorize: () => true }),
    );
    const leases = await Promise.all(
      services.map((service) =>
        service.acquire({
          subject: { id: 'test' },
          capability: { id: 'native', version: 1 },
          generation: 1,
          policy: { root, operations: ['file_write'], access: 'read-write' },
        }),
      ),
    );
    const outcomes = await Promise.all(
      leases.map((lease, index) =>
        lease.write(
          { path: 'competing.txt', content: `writer-${index}`, expectedVersion: null },
          { operationId: `create-${index}` },
        ),
      ),
    );
    const winners = outcomes.flatMap((outcome, index) =>
      outcome.status === 'returned' ? [index] : [],
    );
    expect(winners).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status !== 'returned')).toHaveLength(7);
    expect(await readFile(path.join(root, 'competing.txt'), 'utf8')).toBe(`writer-${winners[0]}`);
    await Promise.all(leases.map((lease) => lease.release()));
  });
  it('rejects traversal, denied subtrees, symlink escapes and read-only mutation', async () => {
    const { root, lease } = await setup({ deniedPaths: ['private'] });
    for (const file of ['../outside.txt', 'private/key.txt']) {
      expect(await lease.write({ path: file, content: 'x' }, { operationId: file })).toMatchObject({
        effect: 'not_applied',
        error: { code: 'FILE_EXEC_PATH_DENIED' },
      });
    }
    const outside = await mkdtemp(path.join(tmpdir(), 'miao-node-outside-'));
    roots.push(outside);
    await writeFile(path.join(outside, 'public.txt'), 'fixture');
    await symlink(outside, path.join(root, 'linked'), 'dir');
    expect(await lease.read({ path: 'linked/public.txt' }, { operationId: 'link' })).toMatchObject({
      effect: 'not_applied',
      error: { code: 'FILE_EXEC_PATH_DENIED' },
    });
    const readOnly = await setup({ access: 'read', operations: ['file_read', 'file_write'] });
    expect(
      await readOnly.lease.write({ path: 'x', content: 'x' }, { operationId: 'ro' }),
    ).toMatchObject({ effect: 'not_applied', error: { code: 'FILE_EXEC_PERMISSION_DENIED' } });
  });
  it('reauthorizes immediately before dispatch and rejects exec network denial', async () => {
    let allowed = true;
    const { root, lease } = await setup({}, () => allowed);
    allowed = false;
    expect(await lease.write({ path: 'x', content: 'x' }, { operationId: 'denied' })).toMatchObject(
      { effect: 'not_applied' },
    );
    await expect(readFile(path.join(root, 'x'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(setup({ network: 'deny' })).rejects.toMatchObject({
      code: 'FILE_EXEC_POLICY_UNSUPPORTED',
    });
  });
  it('runs an ordinary shell under host permissions with explicit environment overrides', async () => {
    const { lease } = await setup({ environment: { MIAO_FIXTURE: 'ordinary-host-shell' } });
    const result = await lease.exec(
      {
        command:
          process.platform === 'win32' ? 'echo %MIAO_FIXTURE%' : 'printf "%s" "$MIAO_FIXTURE"',
      },
      { operationId: 'exec' },
    );
    expect(result).toMatchObject({
      status: 'returned',
      effect: 'committed',
      value: {
        output: expect.stringContaining('ordinary-host-shell'),
        exitCode: 0,
        settled: false,
      },
    });
    expect((await lease.release()).released).toBe(true);
  });
  it('permits host exec outside file-tool scope without claiming isolation', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'miao-host-exec-fixture-'));
    roots.push(outside);
    const fixture = path.join(outside, 'public-fixture.txt');
    const { lease } = await setup({ access: 'read', environment: { MIAO_OUTSIDE: fixture } });
    const result = await lease.exec(
      {
        command: `"${process.execPath}" -e "require('node:fs').writeFileSync(process.env.MIAO_OUTSIDE,'host fixture')"`,
      },
      { operationId: 'host-access' },
    );
    expect(result).toMatchObject({ status: 'returned', value: { settled: false } });
    expect(await readFile(fixture, 'utf8')).toBe('host fixture');
    expect(await lease.read({ path: fixture }, { operationId: 'file-scope' })).toMatchObject({
      effect: 'not_applied',
      error: { code: 'FILE_EXEC_PATH_DENIED' },
    });
  });
  it('does not dispatch an already cancelled invocation', async () => {
    const { root, lease } = await setup();
    const controller = new AbortController();
    controller.abort();
    expect(
      await lease.write(
        { path: 'cancelled', content: 'x' },
        { operationId: 'cancelled', signal: controller.signal },
      ),
    ).toMatchObject({ status: 'failed', effect: 'not_applied' });
    await expect(readFile(path.join(root, 'cancelled'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('reports timeout as unknown and never replays the command', async () => {
    const { lease } = await setup();
    const command = `${process.platform === 'win32' ? '' : 'exec '}"${process.execPath}" -e "setTimeout(()=>{},10000)"`;
    const result = await lease.exec({ command, timeoutMs: 30 }, { operationId: 'timeout' });
    expect(result).toMatchObject({
      status: 'unknown',
      effect: 'unknown',
      value: { stoppedBy: 'timed_out', settled: false },
    });
    expect(await lease.exec({ command, timeoutMs: 30 }, { operationId: 'timeout' })).toBe(result);
    expect((await lease.release()).released).toBe(false);
  });
});

/**
 * Line numbers a person recognises, and a cursor that never skips content.
 *
 * The audit found a three-line file reported as four lines, with `lastLine` agreeing with the
 * mistake; a read cut inside a long line then pointed `nextOffset` past the rest of that line.
 */
describe('file_read line counting and paging', () => {
  const read = async (content: string, input: Record<string, unknown> = {}) => {
    const { root, lease } = await setup();
    await writeFile(path.join(root, 'doc.txt'), content);
    return lease.read({ path: 'doc.txt', ...input }, { operationId: 'read-' + Math.random() });
  };

  it('does not count the trailing newline as a line', async () => {
    const result = await read('one\ntwo\nthree\n');
    expect(result).toMatchObject({
      status: 'returned',
      value: { totalLines: 3, firstLine: 1, lastLine: 3, truncated: false },
    });
    expect(result.value).not.toHaveProperty('nextOffset');
  });

  it('counts the same lines with or without a final newline, and returns the file verbatim', async () => {
    // The count is the same; the text is not. A read must never rewrite the file it read.
    expect((await read('a\nb\n')).value).toMatchObject({
      totalLines: 2,
      lastLine: 2,
      text: 'a\nb\n',
    });
    expect((await read('a\nb')).value).toMatchObject({ totalLines: 2, lastLine: 2, text: 'a\nb' });
  });

  it('round-trips a read into a write without changing a byte', async () => {
    const source = 'one\ntwo\n\nthree\n';
    const { root, lease } = await setup();
    await writeFile(path.join(root, 'source.txt'), source);
    const readBack = await lease.read({ path: 'source.txt' }, { operationId: 'verbatim-read' });
    const copied = await lease.write(
      { path: 'copy.txt', content: readBack.value!.text },
      { operationId: 'verbatim-write' },
    );
    expect(copied).toMatchObject({ status: 'returned', effect: 'committed' });
    expect(await readFile(path.join(root, 'copy.txt'), 'utf8')).toBe(source);
  });

  it('keeps every line terminator when paging, so the pages join back to the file', async () => {
    const source = 'a\nb\nc\n';
    const { root, lease } = await setup();
    await writeFile(path.join(root, 'source.txt'), source);
    const first = await lease.read(
      { path: 'source.txt', offset: 1, limit: 1 },
      { operationId: 'page-1' },
    );
    expect(first.value).toMatchObject({ text: 'a\n', firstLine: 1, lastLine: 1, nextOffset: 2 });
    const second = await lease.read(
      { path: 'source.txt', offset: 2, limit: 1 },
      { operationId: 'page-2' },
    );
    expect(second.value).toMatchObject({ text: 'b\n', firstLine: 2, lastLine: 2, nextOffset: 3 });
    const last = await lease.read({ path: 'source.txt', offset: 3 }, { operationId: 'page-3' });
    expect(last.value).toMatchObject({ text: 'c\n', truncated: false });
    expect(`${first.value!.text}${second.value!.text}${last.value!.text}`).toBe(source);
  });

  it('counts an empty file as zero lines and blank lines as lines', async () => {
    expect((await read('')).value).toMatchObject({ totalLines: 0, text: '', truncated: false });
    expect((await read('a\n\nb\n')).value).toMatchObject({ totalLines: 3, lastLine: 3 });
  });

  it('pages by line offset without losing or repeating content', async () => {
    const source = 'one\ntwo\nthree\nfour\nfive\n';
    const pages: string[] = [];
    let offset = 1;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await read(source, { offset, limit: 2 });
      pages.push(page.value!.text as string);
      if (!page.value!.nextOffset) break;
      expect(page.value!.nextOffset).toBe(offset + 2);
      offset = page.value!.nextOffset as number;
    }
    // Pages already carry their terminators; concatenating them must reproduce the file.
    expect(pages.join('')).toBe(source);
  });

  it('cuts a long line at the byte cap and refuses a fictional next offset', async () => {
    const { root, lease } = await setup({ maxReadBytes: 8 });
    await writeFile(path.join(root, 'doc.txt'), `${'x'.repeat(40)}\nsecond\n`);
    const result = await lease.read({ path: 'doc.txt' }, { operationId: 'long-line' });
    expect(result).toMatchObject({
      status: 'returned',
      value: { totalLines: 2, truncated: true, partialLine: true },
    });
    expect(result.value).not.toHaveProperty('nextOffset');
    expect((result.value!.text as string).length).toBeLessThanOrEqual(8);
  });

  it('keeps multi-byte characters intact when the cap falls inside one', async () => {
    const { root, lease } = await setup({ maxReadBytes: 7 });
    await writeFile(path.join(root, 'doc.txt'), '中文内容\n下一行\n');
    const result = await lease.read({ path: 'doc.txt' }, { operationId: 'multibyte' });
    const text = result.value!.text as string;
    expect(text).toBe('中文');
    expect(text).not.toContain('\uFFFD');
  });

  it('reports a create as exclusive and a guarded replace as version-checked', async () => {
    const { root, lease } = await setup();
    const created = await lease.write(
      { path: 'a.txt', content: 'a', expectedVersion: null },
      { operationId: 'c' },
    );
    expect(created.value).toMatchObject({ atomicity: 'atomic-create', conditional: 'exclusive' });
    const replaced = await lease.write(
      { path: 'a.txt', content: 'b', expectedVersion: created.value!.version },
      { operationId: 'r' },
    );
    expect(replaced.value).toMatchObject({
      atomicity: 'atomic-replace',
      conditional: 'checked-before-commit',
    });
    const unguarded = await lease.write({ path: 'b.txt', content: 'b' }, { operationId: 'u' });
    expect(unguarded.value).toMatchObject({ atomicity: 'atomic-create', conditional: 'none' });
    await expect(readFile(path.join(root, 'a.txt'), 'utf8')).resolves.toBe('b');
  });
});

describe('what a failed or partial read reports', () => {
  it('names the file the caller addressed, not the host path it resolved to', async () => {
    const { root, lease } = await setup();
    const missing = await lease.read({ path: 'missing/report.md' }, { operationId: 'r' });
    expect(missing).toMatchObject({
      status: 'failed',
      error: { code: 'FILE_EXEC_FILE_NOT_FOUND' },
    });
    expect(missing.error!.message).toBe('The file does not exist: missing/report.md');
    expect(missing.error!.message).not.toContain(root);
    expect(missing.error!.message).not.toContain(homedir());
  });

  it('pages by lines as well as bytes, and reports the whole file beside the page', async () => {
    const { lease } = await setup();
    await lease.write(
      {
        path: 'long.txt',
        content: Array.from({ length: 2_100 }, (_, i) => `line ${i}`).join('\n'),
      },
      { operationId: 'w' },
    );
    const first = await lease.read({ path: 'long.txt' }, { operationId: 'r1' });
    expect(first).toMatchObject({
      value: {
        firstLine: 1,
        lastLine: 2_000,
        totalLines: 2_100,
        truncated: true,
        nextOffset: 2_001,
      },
    });
    if (first.value?.kind !== 'text') throw new Error('expected a text page');
    expect(first.value.bytes).toBeLessThan(first.value.totalBytes);
    const rest = await lease.read({ path: 'long.txt', offset: 2_001 }, { operationId: 'r2' });
    expect(rest).toMatchObject({ value: { firstLine: 2_001, lastLine: 2_100, truncated: false } });
    expect(rest.value?.kind === 'text' && rest.value.nextOffset).toBeUndefined();
  });
});
