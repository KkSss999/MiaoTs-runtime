import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it as concurrentIt } from './vitest-compat';
import {
  ContextDiscoveryError,
  DEFAULT_CONTEXT_FILE_MAX_BYTES,
  truncateUtf8,
  validateContextDiscoveryOptions,
} from '../src/context/discovery';
import { NodeContextDiscovery } from '../src/context-discovery/node-filesystem';
import { contextHash } from '../src/context/fingerprint';

// One module-scoped teardown list: these tests must not overlap under `bun test --concurrent`.
const it = concurrentIt.serial;
const temporary: string[] = [];
async function temp(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'miao-context-discovery-'));
  temporary.push(directory);
  return directory;
}
async function file(
  directory: string,
  name: string,
  content: string | Uint8Array,
): Promise<string> {
  const target = path.join(directory, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}
function input(
  scopeRoot?: string,
  overrides: Partial<Parameters<NodeContextDiscovery['discover']>[0]> = {},
) {
  return { workspaceId: 'ws', sessionId: 's', agentId: null, scopeRoot, ...overrides };
}
function source(id: string, rootIds: string[], overrides: Record<string, unknown> = {}) {
  return {
    id,
    rootIds,
    names: ['AGENTS.md'],
    discovery: 'root' as const,
    assembly: 'instruction' as const,
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('context discovery configuration', () => {
  it('defaults to an empty, opt-in configuration', () => {
    const value = validateContextDiscoveryOptions();
    expect(value.sources).toEqual([]);
    expect(value.roots.size).toBe(0);
    expect(value.maxFileBytes).toBe(DEFAULT_CONTEXT_FILE_MAX_BYTES);
  });

  it('normalizes declaration order and per-source limits', () => {
    const value = validateContextDiscoveryOptions({
      roots: [{ id: 'root', scope: 'host', path: '/tmp' }],
      sources: [source('one', ['root']), source('two', ['root'], { order: 9, maxBytes: 12 })],
    });
    expect(value.sources.map((item) => item.providerOrder)).toEqual([1000, 1009]);
    expect(value.sources[1]!.maxBytes).toBe(12);
  });

  it.each([
    [
      'duplicate source ids',
      [source('same', ['root']), source('same', ['root'])],
      'CONTEXT_DISCOVERY_SOURCE_ID_DUPLICATE',
    ],
    ['unknown roots', [source('one', ['missing'])], 'CONTEXT_DISCOVERY_ROOT_UNKNOWN'],
    [
      'escaping names',
      [source('one', ['root'], { names: ['../AGENTS.md'] })],
      'CONTEXT_DISCOVERY_NAME_INVALID',
    ],
    [
      'absolute names',
      [source('one', ['root'], { names: ['/AGENTS.md'] })],
      'CONTEXT_DISCOVERY_NAME_INVALID',
    ],
    [
      'missing parent boundary',
      [source('one', ['root'], { discovery: 'parents' })],
      'CONTEXT_DISCOVERY_BOUNDARY_INVALID',
    ],
  ])('rejects %s', (_label, sources, code) => {
    expect(() =>
      validateContextDiscoveryOptions({
        roots: [{ id: 'root', scope: 'host', path: '/tmp' }],
        sources: sources as never,
      }),
    ).toThrowError(code as string);
  });

  it('rejects a relative host root and an absolute workspace root', () => {
    expect(() =>
      validateContextDiscoveryOptions({
        roots: [{ id: 'root', scope: 'host', path: 'relative' }],
        sources: [],
      }),
    ).toThrowError('CONTEXT_DISCOVERY_ROOT_PATH_INVALID');
    expect(() =>
      validateContextDiscoveryOptions({
        roots: [{ id: 'root', scope: 'workspace', path: '/tmp' }],
        sources: [],
      }),
    ).toThrowError('CONTEXT_DISCOVERY_ROOT_PATH_INVALID');
  });
});

describe('pure UTF-8 truncation', () => {
  it('keeps short text unchanged', () => {
    expect(truncateUtf8('short', 20)).toMatchObject({ text: 'short', truncated: false, bytes: 5 });
  });

  it('cuts at a UTF-8 boundary and records the original size', () => {
    const value = truncateUtf8('ab中文', 5, 8);
    expect(value.truncated).toBe(true);
    expect(value.text).toContain('ab');
    expect(value.text).toContain('retained 5 of 8 bytes');
    expect(value.bytes).toBe(5);
  });
});

describe('Node context discovery', () => {
  it('selects the first readable alias per directory and reports shadowed names', async () => {
    const root = await temp();
    await file(root, 'AGENTS.md', 'plain');
    await file(root, 'AGENTS.override.md', 'override');
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [source('rules', ['root'], { names: ['AGENTS.override.md', 'AGENTS.md'] })],
    });
    const result = await discovery.discover(input());
    expect(result.files[0]).toMatchObject({
      relativePath: 'AGENTS.override.md',
      status: 'included',
      content: 'override',
    });
    expect(result.files.find((item) => item.relativePath === 'AGENTS.md')).toMatchObject({
      status: 'skipped',
      reason: 'SHADOWED_BY:AGENTS.override.md',
    });
    expect(result.revision).toBe(contextHash({ sources: result.sources, files: result.files }));
  });

  it('ignores a directory candidate and falls through to the next name', async () => {
    const root = await temp();
    await mkdir(path.join(root, 'AGENTS.override.md'));
    await file(root, 'AGENTS.md', 'plain');
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [source('rules', ['root'], { names: ['AGENTS.override.md', 'AGENTS.md'] })],
    });
    const result = await discovery.discover(input());
    expect(result.files.find((item) => item.relativePath === 'AGENTS.md')).toMatchObject({
      status: 'included',
      content: 'plain',
    });
    expect(result.files.find((item) => item.relativePath === 'AGENTS.override.md')).toMatchObject({
      status: 'skipped',
      reason: 'NOT_REGULAR_FILE',
    });
  });

  it('walks parents outer to inner and honors maxDepth', async () => {
    const outer = await temp();
    const root = path.join(outer, 'project', 'sub');
    await mkdir(root, { recursive: true });
    await file(outer, 'project/AGENTS.md', 'outer');
    await file(root, 'AGENTS.md', 'inner');
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [
        source('rules', ['root'], { discovery: 'parents', boundary: path.join(outer, 'project') }),
      ],
    });
    const result = await discovery.discover(input());
    expect(
      result.files.filter((item) => item.status === 'included').map((item) => item.content),
    ).toEqual(['outer', 'inner']);

    const limited = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [
        source('rules', ['root'], {
          discovery: 'parents',
          boundary: path.join(outer, 'project'),
          maxDepth: 0,
        }),
      ],
    });
    const limitedResult = await limited.discover(input());
    expect(
      limitedResult.files.filter((item) => item.status === 'included').map((item) => item.content),
    ).toEqual(['inner']);
  });

  it('requires exact workspace trust before reading a file', async () => {
    const scope = await temp();
    await file(scope, 'rules/AGENTS.md', 'secret');
    const roots = [
      { id: 'root', scope: 'workspace' as const, path: 'rules', projectTrust: async () => false },
    ];
    const discovery = new NodeContextDiscovery({ roots, sources: [source('rules', ['root'])] });
    const denied = await discovery.discover(input(scope));
    expect(denied.sources[0]).toMatchObject({ status: 'excluded', reason: 'NO_ACTIVE_ROOTS' });
    expect(denied.files).toEqual([]);

    const allowed = new NodeContextDiscovery({
      roots: [{ ...roots[0]!, projectTrust: async () => true }],
      sources: [source('rules', ['root'])],
    });
    const result = await allowed.discover(input(scope));
    expect(result.files[0]).toMatchObject({ status: 'included', content: 'secret' });
  });

  it('excludes a workspace root when the Host scope root is unavailable', async () => {
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'workspace', path: 'rules' }],
      sources: [source('rules', ['root'])],
    });
    const result = await discovery.discover(input());
    expect(result.sources[0]!.roots[0]).toMatchObject({
      status: 'excluded',
      reason: 'SCOPE_ROOT_UNAVAILABLE',
    });
  });

  it('deduplicates one realpath and rejects a cross-source claim', async () => {
    const root = await temp();
    await mkdir(path.join(root, 'nested'));
    await file(root, 'AGENTS.md', 'shared');
    await symlink(path.join(root, 'AGENTS.md'), path.join(root, 'nested', 'AGENTS.md'));
    const same = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [source('rules', ['root'], { discovery: 'parents', boundary: root })],
    });
    const result = await same.discover(input());
    expect(result.files.filter((item) => item.status === 'included')).toHaveLength(1);

    await expect(
      new NodeContextDiscovery({
        roots: [{ id: 'root', scope: 'host', path: root }],
        sources: [source('one', ['root']), source('two', ['root'])],
      }).discover(input()),
    ).rejects.toMatchObject({ code: 'CONTEXT_DISCOVERY_DUPLICATE' });
  });

  it('skips a symlink whose realpath leaves the root', async () => {
    const outer = await temp();
    const root = path.join(outer, 'project');
    await mkdir(root, { recursive: true });
    await file(outer, 'outside.md', 'outside');
    await symlink(path.join(outer, 'outside.md'), path.join(root, 'AGENTS.md'));
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [source('rules', ['root'])],
    });
    const result = await discovery.discover(input());
    expect(result.files[0]).toMatchObject({ status: 'skipped', reason: 'SYMLINK_ESCAPE' });
  });

  it('strips BOM, skips empty/binary/invalid files, and truncates large text', async () => {
    const root = await temp();
    await file(root, 'bom.md', '\uFEFFcontent');
    await file(root, 'empty.md', '');
    await file(root, 'binary.md', new Uint8Array([65, 0, 66]));
    await file(root, 'invalid.md', new Uint8Array([0xff, 0xfe]));
    await file(root, 'large.md', 'abcdefghij');
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [
        source('bom', ['root'], { names: ['bom.md'] }),
        source('empty', ['root'], { names: ['empty.md'] }),
        source('binary', ['root'], { names: ['binary.md'] }),
        source('invalid', ['root'], { names: ['invalid.md'] }),
        source('large', ['root'], { names: ['large.md'], maxBytes: 5 }),
      ],
    });
    const result = await discovery.discover(input());
    const bySource = Object.fromEntries(result.files.map((item) => [item.sourceId, item]));
    expect(bySource.bom).toMatchObject({ status: 'included', content: 'content' });
    expect(bySource.empty).toMatchObject({ status: 'skipped', reason: 'EMPTY' });
    expect(bySource.binary).toMatchObject({ status: 'skipped', reason: 'BINARY_CONTENT' });
    expect(bySource.invalid).toMatchObject({ status: 'skipped', reason: 'INVALID_UTF8' });
    expect(bySource.large).toMatchObject({ status: 'truncated', bytes: 5, originalBytes: 10 });
    expect(bySource.large!.content).toContain('retained 5 of 10 bytes');
  });

  it('reports missing candidates without failing the source', async () => {
    const root = await temp();
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [source('rules', ['root'])],
    });
    const result = await discovery.discover(input());
    expect(result.files[0]).toMatchObject({
      status: 'skipped',
      reason: 'NOT_FOUND',
      matchedName: null,
    });
    expect(result.sources[0]).toMatchObject({ status: 'active' });
  });

  it('orders sources by resolved order, not declaration order', async () => {
    const root = await temp();
    await file(root, 'A.md', 'A');
    await file(root, 'B.md', 'B');
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [
        source('later', ['root'], { names: ['A.md'], order: 10 }),
        source('earlier', ['root'], { names: ['B.md'], order: -1 }),
      ],
    });
    const result = await discovery.discover(input());
    expect(result.sources.map((item) => item.sourceId)).toEqual(['earlier', 'later']);
    expect(result.files.map((item) => item.content)).toEqual(['B', 'A']);
  });

  it('keeps discovery off without touching a root', async () => {
    const root = await temp();
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: path.join(root, 'missing') }],
      sources: [source('rules', ['root'], { discovery: 'off' })],
    });
    const result = await discovery.discover(input());
    expect(result.sources[0]).toMatchObject({ status: 'excluded', reason: 'DISCOVERY_OFF' });
    expect(result.files).toEqual([]);
  });

  it('throws a typed configuration error for an invalid boundary', async () => {
    const root = await temp();
    const discovery = new NodeContextDiscovery({
      roots: [{ id: 'root', scope: 'host', path: root }],
      sources: [
        source('rules', ['root'], { discovery: 'parents', boundary: path.join(root, 'missing') }),
      ],
    });
    await expect(discovery.discover(input())).rejects.toBeInstanceOf(ContextDiscoveryError);
  });
});
