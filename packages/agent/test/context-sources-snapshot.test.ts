import { describe, expect, it } from './vitest-compat';
import { contextHash } from '../src/context/fingerprint';
import { OFFICIAL_HARNESS_CONTENT } from '../src/harness/profiles';
import { createHarnessSnapshot, readHarnessSnapshot } from '../src/harness/snapshot';
import { composeHarnessPrompt, resolveHarness } from '../src/harness/compose';
import type { ContextSourcesSnapshot } from '../src/contracts/context';

const base = {
  catalog: OFFICIAL_HARNESS_CONTENT.export(),
  skills: [],
  contextVersions: {},
};
const identity = {
  sessionId: 's',
  workspaceId: 'w',
  agentId: null,
  storeId: null,
  role: 'workspace' as const,
};

function file(content: string, overrides: Partial<ContextSourcesSnapshot['files'][number]> = {}) {
  return {
    sourceId: 'rules',
    rootId: 'host',
    relativePath: 'RULES.md',
    matchedName: 'RULES.md',
    assembly: 'instruction' as const,
    order: 0,
    status: 'included' as const,
    reason: null,
    contentHash: contextHash(content),
    bytes: Buffer.byteLength(content),
    originalBytes: Buffer.byteLength(content),
    estimatedTokens: 1,
    content,
    ...overrides,
  };
}
function sources(files: ContextSourcesSnapshot['files']): ContextSourcesSnapshot {
  return {
    sources: [
      {
        sourceId: 'rules',
        rootIds: ['host'],
        discovery: 'root',
        assembly: 'instruction',
        order: 0,
        status: files.some((item) => item.status === 'included' || item.status === 'truncated')
          ? 'active'
          : 'excluded',
        reason: null,
        roots: [{ rootId: 'host', status: 'active', reason: null }],
      },
    ],
    files,
    revision: contextHash({ sources: [], files }),
  };
}
function withRevision(value: Omit<ContextSourcesSnapshot, 'revision'>): ContextSourcesSnapshot {
  return { ...value, revision: contextHash(value) };
}

describe('pinned context file sources', () => {
  it('keeps historical snapshots readable with their original revision', () => {
    const legacy = { ...base };
    const value = { schemaVersion: 1 as const, ...legacy };
    const snapshot = { ...value, revision: contextHash(value) };
    expect(readHarnessSnapshot(snapshot)).toEqual({ ...value, revision: snapshot.revision });
    expect(readHarnessSnapshot(snapshot)).not.toHaveProperty('contextSources');
  });

  it('round-trips an optional file-source section without changing old shapes', () => {
    const contextSources = withRevision({
      sources: sources([file('rules')]).sources,
      files: [file('rules')],
    });
    const created = createHarnessSnapshot({ ...base, contextSources });
    expect(created.contextSources?.files[0]?.content).toBe('rules');
    expect(readHarnessSnapshot(created)).toEqual(created);
    expect(createHarnessSnapshot(base)).not.toHaveProperty('contextSources');
  });

  it('rejects a changed content hash and multiple effective replacements', () => {
    const invalid = file('rules', { contentHash: contextHash('other') });
    const value = withRevision({ sources: sources([invalid]).sources, files: [invalid] });
    expect(() => createHarnessSnapshot({ ...base, contextSources: value })).toThrow(
      'HARNESS_CONTEXT_FILE_HASH_MISMATCH',
    );
    const replacement = file('one', { assembly: 'replace-base' });
    const second = file('two', { assembly: 'replace-base', relativePath: 'OTHER.md' });
    const conflict = withRevision({
      sources: sources([replacement, second]).sources,
      files: [replacement, second],
    });
    expect(() => createHarnessSnapshot({ ...base, contextSources: conflict })).toThrow(
      'CONTEXT_DISCOVERY_REPLACE_CONFLICT',
    );
  });

  it('uses a pinned replacement only for the framework preamble', () => {
    const plan = resolveHarness({
      identity,
      toolNames: [],
      baseInstructionsOverride: 'Custom framework text.',
    });
    const prompt = composeHarnessPrompt('Default framework text.', plan);
    expect(prompt).toContain('Custom framework text.');
    expect(prompt).not.toContain('Default framework text.');
    expect(prompt).toContain('Harness profile: miao.agent');
    expect(prompt).toContain('evidence');
  });
});
