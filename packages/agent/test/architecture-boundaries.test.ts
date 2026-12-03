import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from './vitest-compat';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? files(file) : file.endsWith('.ts') ? [file] : [];
  });
}
function staticImports(file: string) {
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const imports: Array<{ module: string; start: number }> = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      imports.push({ module: node.moduleSpecifier.text, start: node.getStart(tree) });
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      imports.push({ module: node.arguments[0].text, start: node.getStart(tree) });
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return imports;
}
function resolveImport(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const resolved = path.normalize(path.join(path.dirname(fromFile), specifier));
  for (const candidate of [resolved + '.ts', path.join(resolved, 'index.ts'), resolved]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next candidate */
    }
  }
  return undefined;
}
/** Lower ranks are dependencies. A higher rank is a reverse dependency. */
const layerRank: Record<string, number> = {
  text: 0,
  foundation: 1,
  contracts: 2,
  errors: 3,
  results: 4,
  usage: 5,
  model: 6,
  core: 7,
  client: 8,
  'file-exec': 11,
  'native-tools': 11,
  agent: 12,
  agents: 12,
  context: 12,
  'context-discovery': 12,
  events: 12,
  harness: 12,
  plugins: 12,
  runtime: 12,
  sessions: 12,
  skills: 12,
  storage: 12,
  tools: 12,
  server: 13,
  '(root)': 14,
};
const osAdapterLayers = new Set(['context-discovery', 'file-exec', 'plugins', 'skills', 'storage']);
function layerOf(file: string): string {
  const top = path.relative(sourceRoot, file).split(path.sep)[0] ?? '';
  return top.endsWith('.ts') ? '(root)' : top;
}

describe('architecture boundaries', () => {
  it('keeps contracts and domain entry points independent of application, persistence, and OS adapters', () => {
    const domains = [
      ...files(path.join(sourceRoot, 'contracts')),
      ...files(path.join(sourceRoot, 'core')),
      ...files(path.join(sourceRoot, 'context')),
      path.join(sourceRoot, 'harness/coordinator.ts'),
    ];
    const forbidden =
      /(?:^|\/)(?:server|runtime|storage|native-tools)\/|(?:^|\/)(?:sandbox|file-exec)\/(?:native|process|macos|linux)\b|^node:(?:fs(?:\/promises)?|child_process|sqlite)$/;
    for (const file of domains) {
      const imports = staticImports(file).filter((item) => forbidden.test(item.module));
      expect(imports, path.relative(sourceRoot, file)).toEqual([]);
    }
  });

  it('keeps the public root limited to the application service and stable capabilities', () => {
    const publicRoot = readFileSync(path.join(sourceRoot, 'index.ts'), 'utf8');
    for (const internalName of [
      'AgentRuntime',
      'AgentManager',
      'HarnessStore',
      'SqliteAgentSessionStore',
    ])
      expect(publicRoot).not.toMatch(new RegExp(`\\b${internalName}\\b`));
    expect(publicRoot).toContain('./server/agent-application');
    expect(publicRoot).toContain('./client');
    expect(publicRoot).not.toMatch(
      /SandboxService|SandboxModule|MacOSSandboxDriver|LinuxSandboxDriver|LinuxCgroupSupervisor/,
    );
    const manifest = JSON.parse(
      readFileSync(path.resolve(sourceRoot, '../package.json'), 'utf8'),
    ) as { exports: Record<string, string> };
    expect(manifest.exports['./sandbox']).toBeUndefined();
    expect(manifest.exports['./file-exec']).toBeDefined();
  });

  it('publishes the file database opener and provider types without the SQLite driver', () => {
    const root = readFileSync(path.join(sourceRoot, 'index.ts'), 'utf8');
    const service = readFileSync(path.join(sourceRoot, 'server/index.ts'), 'utf8');
    const published = [
      'openAgentDatabase',
      'OpenAgentDatabaseOptions',
      'OpenedAgentDatabase',
      'AgentDatabaseBackupInfo',
      'AgentProviderConfig',
      'ProviderApiFormat',
    ];
    const hidden = ['createSqliteAgentPersistence', 'bindMigrationBackup', 'SqliteDatabase'];
    for (const source of [root, service]) {
      for (const name of published) expect(source).toContain(name);
      for (const name of hidden) expect(source).not.toContain(name);
    }
    const manifest = JSON.parse(
      readFileSync(path.resolve(sourceRoot, '../package.json'), 'utf8'),
    ) as { exports: Record<string, string> };
    expect(manifest.exports['.']).toBe('./src/index.ts');
    expect(manifest.exports['./service']).toBe('./src/server/index.ts');
    for (const [key, value] of Object.entries(manifest.exports)) {
      expect(key).not.toBe('./storage');
      expect(value).not.toContain('agent-persistence');
      expect(value).not.toContain('foundation/storage');
      expect(value).not.toContain('foundation/contracts/sqlite');
    }
  });

  it('names a consumer only in the legacy decode table', () => {
    // Legacy product values are input. Anything else naming a consumer is business logic here.
    const named = files(sourceRoot)
      .filter((file) => /vendlinc/i.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(sourceRoot, file).split(path.sep).join('/'));
    expect(named).toEqual(['foundation/contracts/legacy-values.ts']);
  });

  it('contains one authoritative tool and Context registry in the running application', () => {
    const application = files(path.join(sourceRoot, 'runtime'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    expect(application.match(/new ToolRegistry\s*\(/g) ?? []).toHaveLength(1);
    const harness = readFileSync(path.join(sourceRoot, 'runtime/session-harness.ts'), 'utf8');
    expect(harness.match(/new HarnessContextRegistry(?:<[^\n]*?>)?\s*\(/g) ?? []).toHaveLength(1);
    expect(application).toContain('new PluginRuntime');
  });

  it('ranks every top-level src layer and rejects a reverse dependency', () => {
    const directories = readdirSync(sourceRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const ranked = Object.keys(layerRank)
      .filter((layer) => layer !== '(root)')
      .sort();
    expect(directories).toEqual(ranked);
    const contractRoot = path.join(sourceRoot, 'foundation/contracts');
    const publicContracts = path.join(sourceRoot, 'contracts');
    const violations: string[] = [];
    for (const file of files(sourceRoot)) {
      const from = layerOf(file);
      const rank = layerRank[from];
      expect(rank, path.relative(sourceRoot, file)).toEqual(expect.any(Number));
      for (const imported of staticImports(file)) {
        if (
          !osAdapterLayers.has(from) &&
          /^node:(?:fs(?:\/promises)?|child_process|sqlite)$/.test(imported.module)
        )
          violations.push(`${path.relative(sourceRoot, file)} imports ${imported.module}`);
        const target = resolveImport(file, imported.module);
        if (!imported.module.startsWith('.')) continue;
        if (!target) {
          violations.push(
            `${path.relative(sourceRoot, file)} has unresolved import ${imported.module}`,
          );
          continue;
        }
        const to = layerOf(target);
        if ((layerRank[to] ?? Number.POSITIVE_INFINITY) > rank)
          violations.push(
            `${path.relative(sourceRoot, file)} (${from}:${rank}) imports ${path.relative(sourceRoot, target)} (${to}:${layerRank[to]})`,
          );
        if (file.startsWith(contractRoot + path.sep) && !target.startsWith(contractRoot + path.sep))
          violations.push(
            `contract vocabulary ${path.relative(sourceRoot, file)} imports ${path.relative(sourceRoot, target)}`,
          );
        const insidePublicContracts =
          target === publicContracts ||
          target.startsWith(publicContracts + path.sep) ||
          target.startsWith(contractRoot + path.sep);
        if (file.startsWith(publicContracts + path.sep) && !insidePublicContracts)
          violations.push(
            `public contracts ${path.relative(sourceRoot, file)} imports ${path.relative(sourceRoot, target)}`,
          );
      }
    }
    expect(violations).toEqual([]);
  });
});
