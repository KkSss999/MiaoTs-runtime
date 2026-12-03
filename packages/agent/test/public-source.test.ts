import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from './vitest-compat';
import { preparePublicSource } from '../scripts/prepare-public-source';

it('creates a source-only snapshot and refuses to overwrite or export inside the checkout', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const temp = mkdtempSync(path.join(tmpdir(), 'miao-public-source-test-'));
  try {
    const output = path.join(temp, 'source');
    const entries = readFileSync(path.join(root, 'SOURCE_ALLOWLIST.txt'), 'utf8')
      .trim()
      .split('\n');
    expect(preparePublicSource(root, output)).toMatchObject({ files: entries.length });
    expect(entries.every((entry) => existsSync(path.join(output, entry)))).toBe(true);
    for (const name of [
      '.git',
      '.env.local',
      'reference',
      'archive',
      'node_modules',
      'PUBLIC_RELEASE_CHECKLIST.md',
      'AGENTS.md',
      'ARCHITECTURE.md',
      'CHANGELOG.md',
      'CONTRIBUTING.md',
      'SECURITY.md',
    ])
      expect(existsSync(path.join(output, name))).toBe(false);
    expect(entries.filter((entry) => entry.endsWith('.md'))).toEqual([
      'README.md',
      'THIRD_PARTY_NOTICES.md',
      'examples/tui-agent/README.md',
    ]);
    const marker = path.join(output, 'marker');
    writeFileSync(marker, 'keep');
    expect(() => preparePublicSource(root, output)).toThrow('PUBLIC_SOURCE_OUTPUT_EXISTS');
    expect(readFileSync(marker, 'utf8')).toBe('keep');
    expect(() => preparePublicSource(root, path.join(root, 'public-output'))).toThrow(
      'PUBLIC_SOURCE_OUTPUT_INSIDE_CHECKOUT',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
