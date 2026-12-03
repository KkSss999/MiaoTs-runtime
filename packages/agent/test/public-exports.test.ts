import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from './vitest-compat';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pinned = JSON.parse(
  readFileSync(path.join(packageRoot, 'test/public-exports.json'), 'utf8'),
) as Record<string, string[]>;

function exportedNames(entries: readonly string[]): Map<string, string[]> {
  const program = ts.createProgram(entries, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  return new Map(
    entries.map((entry) => {
      const source = program.getSourceFile(entry);
      const symbol = source ? checker.getSymbolAtLocation(source) : undefined;
      if (!symbol) throw new Error(`No module symbol for ${entry}`);
      return [
        entry,
        checker
          .getExportsOfModule(symbol)
          .map((item) => item.getName())
          .sort(),
      ];
    }),
  );
}

describe('public package exports', () => {
  const manifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
    exports: Record<string, string>;
  };

  it('pins the export map and the exact names of each subpath', () => {
    expect(Object.keys(manifest.exports).sort()).toEqual(Object.keys(pinned).sort());
    expect(manifest.exports['./testing']).toBeUndefined();
    expect(manifest.exports['./storage-cipher']).toBeUndefined();
    expect(manifest.exports['./sandbox']).toBeUndefined();
    const hidden = ['AgentRuntime', 'AgentManager', 'SqliteHarnessStore', 'AgentStorageCipher'];
    const namesByEntry = exportedNames(
      Object.values(manifest.exports).map((rel) => path.join(packageRoot, rel)),
    );
    for (const [key, rel] of Object.entries(manifest.exports)) {
      expect(rel.startsWith('./src/'), key).toBe(true);
      const names = namesByEntry.get(path.join(packageRoot, rel));
      expect(names, key).toEqual(pinned[key]);
      for (const name of hidden) expect(names, `${key} ${name}`).not.toContain(name);
    }
    for (const name of [
      'HARNESS_SCHEMA_DDL',
      'HARNESS_PARENT_TASK_INDEX_DDL',
      'SqliteHarnessStore',
      'HarnessCoordinator',
      'HarnessReportDelivery',
      'OFFICIAL_HARNESS_CONTENT',
    ])
      expect(pinned['./harness']).not.toContain(name);
  });

  it('builds exactly the files named by the export map', () => {
    const tsup = readFileSync(path.join(packageRoot, 'tsup.config.ts'), 'utf8');
    const built = [...tsup.matchAll(/'((?:src)\/[^']+\.ts)'/g)].map((match) => `./${match[1]}`);
    expect(built.sort()).toEqual(Object.values(manifest.exports).sort());
    expect(tsup).not.toContain('testing');
    expect(tsup).not.toContain('storage-cipher');
  });
});
