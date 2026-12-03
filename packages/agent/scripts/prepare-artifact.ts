import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire, isBuiltin } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { LEGACY_AAD_NAMESPACE } from '../src/foundation/contracts/legacy-values';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(root, '../..');
const bun = process.platform === 'win32' ? 'bun.exe' : 'bun';
const require = createRequire(path.join(root, 'package.json'));
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
if (!/^0\.1\.[23]\d{2}$/.test(manifest.version))
  throw new Error(
    'AGENT_RELEASE_VERSION_INVALID: this release series requires 0.1.200 through 0.1.399.',
  );
const option = process.argv.indexOf('--out');
const output = path.resolve(
  option >= 0
    ? process.argv[option + 1]
    : path.join(workspace, 'artifacts', `miao-agent-${manifest.version}`),
);
if (existsSync(output))
  throw new Error('AGENT_ARTIFACT_OUTPUT_EXISTS: choose a new version or output directory.');

function dependencyDirectory(name: string): string {
  const direct = path.join(root, 'node_modules', name);
  if (existsSync(path.join(direct, 'package.json'))) return direct;
  let directory = path.dirname(require.resolve(name));
  while (true) {
    const file = path.join(directory, 'package.json');
    if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).name === name) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('DEPENDENCY_MANIFEST_UNAVAILABLE:' + name);
    directory = parent;
  }
}

function dependencyManifest(name: string): { version: string } {
  return JSON.parse(readFileSync(path.join(dependencyDirectory(name), 'package.json'), 'utf8'));
}

// Preparing a release compiles this package; framework foundations are owned source.
const dependencies: Record<string, string> = {},
  peerDependencies: Record<string, string> = {};
for (const name of Object.keys(manifest.dependencies)) {
  if (name.startsWith(`@${LEGACY_AAD_NAMESPACE.slice(0, -1)}/`))
    throw new Error('PRODUCT_DEPENDENCY_FORBIDDEN:' + name);
  dependencies[name] = dependencyManifest(name).version;
}
const patches: Record<string, { version: string; sha256: string }> = {};
const workspaceManifest = JSON.parse(readFileSync(path.join(workspace, 'package.json'), 'utf8'));
for (const [name, file] of Object.entries(workspaceManifest.patchedDependencies ?? {})) {
  if (dependencies[name])
    patches[name] = {
      version: dependencies[name],
      sha256: sha(readFileSync(path.resolve(workspace, file as string))),
    };
}
const sourceHash = createHash('sha256');
function hashTree(directory: string, prefix: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const name = path.join(directory, entry.name),
      logical = prefix + '/' + entry.name;
    if (entry.isSymbolicLink()) throw new Error('AGENT_SOURCE_SYMLINK:' + logical);
    if (entry.isDirectory()) hashTree(name, logical);
    else
      sourceHash
        .update(logical)
        .update('\0')
        .update(sha(readFileSync(name)))
        .update('\0');
  }
}
hashTree(path.join(root, 'src'), 'src');
hashTree(path.join(root, 'scripts'), 'scripts');
sourceHash
  .update('tsup.config.ts')
  .update('\0')
  .update(sha(readFileSync(path.join(root, 'tsup.config.ts'))))
  .update('\0');
if (existsSync(path.join(root, 'fixtures'))) hashTree(path.join(root, 'fixtures'), 'fixtures');
for (const file of [
  path.join(root, 'package.json'),
  path.join(root, 'tsconfig.json'),
  path.join(workspace, 'tsconfig.base.json'),
  path.join(workspace, 'bun.lock'),
  path.join(workspace, 'LICENSE'),
  path.join(workspace, 'THIRD_PARTY_NOTICES.md'),
])
  sourceHash.update(readFileSync(file));
const tsupVersion = dependencyManifest('tsup').version;
sourceHash.update(
  JSON.stringify({
    dependencies,
    peerDependencies,
    patches,
    typechecker: ts.version,
    builder: { name: 'tsup', version: tsupVersion },
  }),
);
const sourceDigest = sourceHash.digest('hex');
const staging = mkdtempSync(path.join(tmpdir(), 'miao-agent-artifact-'));
try {
  const packageRoot = path.join(staging, 'package');
  mkdirSync(packageRoot, { recursive: true });
  execFileSync(bun, ['run', 'typecheck'], { cwd: workspace, stdio: 'pipe' });
  execFileSync(
    bun,
    ['x', 'tsup', '--config', 'tsup.config.ts', '--out-dir', path.join(packageRoot, 'dist')],
    { cwd: root, stdio: 'pipe' },
  );
  const files: Record<string, string> = {};
  function hashOutput(directory: string, prefix: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const name = path.join(directory, entry.name),
        logical = prefix + '/' + entry.name;
      if (entry.isSymbolicLink()) throw new Error('AGENT_ARTIFACT_SYMLINK:' + logical);
      if (entry.isDirectory()) hashOutput(name, logical);
      else files[logical] = sha(readFileSync(name));
    }
  }
  hashOutput(path.join(packageRoot, 'dist'), 'dist');
  // Every bare specifier must resolve at the consumer: a declared dependency or a Node builtin.
  // tsup's default `node:`-prefix stripping left `sqlite`, which resolves nowhere.
  function specifiersOf(file: string): string[] {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        found.push(node.moduleSpecifier.text);
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0])
      )
        found.push(node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }
  function assertResolvable(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        assertResolvable(name);
        continue;
      }
      if (!/\.(?:js|d\.ts)$/.test(entry.name)) continue;
      for (const specifierPath of specifiersOf(name)) {
        if (specifierPath.startsWith('.') || specifierPath.startsWith('/')) continue;
        if (specifierPath.startsWith('node:')) {
          if (!isBuiltin(specifierPath))
            throw new Error('AGENT_ARTIFACT_SPECIFIER_UNKNOWN:' + specifierPath);
          continue;
        }
        if (isBuiltin(specifierPath)) continue;
        const segments = specifierPath.split('/');
        const packageName = specifierPath.startsWith('@')
          ? segments.slice(0, 2).join('/')
          : segments[0]!;
        if (dependencies[packageName] || peerDependencies[packageName]) continue;
        throw new Error(
          'AGENT_ARTIFACT_SPECIFIER_UNRESOLVED:' +
            path.relative(packageRoot, name) +
            ':' +
            specifierPath,
        );
      }
    }
  }
  /**
   * Install the packed archive the way a consumer does — its own `node_modules`, holding only the
   * archive and its declared dependencies — and import the public entries with Node. A static
   * specifier check cannot catch a builtin that a bundler rewrote, and the archive, not `dist`, is
   * what a host loads.
   */
  function smokeConsumer(archive: string): void {
    const consumer = mkdtempSync(path.join(tmpdir(), 'miao-agent-consumer-'));
    try {
      writeFileSync(
        path.join(consumer, 'package.json'),
        JSON.stringify({ name: 'miao-agent-artifact-consumer', private: true, type: 'module' }) +
          '\n',
      );
      const modules = path.join(consumer, 'node_modules'),
        scope = path.join(modules, '@miao');
      mkdirSync(scope, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', scope], { stdio: 'pipe' });
      renameSync(path.join(scope, 'package'), path.join(scope, 'agent'));
      // The declared dependencies come from this workspace, so the smoke needs no registry access.
      for (const name of Object.keys(dependencies)) {
        mkdirSync(path.dirname(path.join(modules, name)), { recursive: true });
        symlinkSync(dependencyDirectory(name), path.join(modules, name), 'dir');
      }
      // Check declarations in an isolated NodeNext consumer, including declaration emission.
      const nodeTypes = path.join(workspace, 'node_modules', '@types', 'node');
      mkdirSync(path.join(modules, '@types'), { recursive: true });
      symlinkSync(nodeTypes, path.join(modules, '@types', 'node'), 'dir');
      const consumerEntries = Object.keys(manifest.exports).map((entry) =>
        entry === '.' ? '@miao/agent' : '@miao/agent/' + entry.slice(2),
      );
      writeFileSync(
        path.join(consumer, 'consumer.ts'),
        consumerEntries
          .map(
            (entry, index) =>
              `import * as entry${index} from ${JSON.stringify(entry)};\nexport { entry${index} };`,
          )
          .join('\n') +
          `
import { ContextManager } from '@miao/agent/context';
import type { CompactionRouteSnapshot } from '@miao/agent/context';
import { HarnessVersionUseLedger, InMemoryHarnessStore } from '@miao/agent/harness';
import type { HarnessRecordKind, VersionUse, VersionUseKey, VersionUseLedger, VersionUseOwner } from '@miao/agent/harness';
export const route: CompactionRouteSnapshot = { providerId: 'p', modelId: 'm', api: 'a', contextWindow: 1000, maxOutputTokens: 100, thinkingLevel: 'off' };
export const manager = new ContextManager({ contextWindow: () => 1000 });
export const store = new InMemoryHarnessStore();
export const ledger = new HarnessVersionUseLedger(store, { workspaceId: 'w', agentId: 'a', storeId: null, sessionId: 's', taskId: 't', executionId: null, runId: null });
export type PublicTypes = [HarnessRecordKind, VersionUse, VersionUseKey, VersionUseLedger, VersionUseOwner];
`,
      );
      writeFileSync(
        path.join(consumer, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            skipLibCheck: false,
            declaration: true,
            emitDeclarationOnly: true,
            outDir: 'types',
          },
          include: ['consumer.ts'],
        }),
      );
      execFileSync(
        process.execPath,
        [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'],
        { cwd: consumer, stdio: 'pipe' },
      );
      const entries = consumerEntries;
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `for (const entry of ${JSON.stringify(entries)}) await import(entry);
const { createAgentApplication, openAgentDatabase } = await import('@miao/agent');
if (typeof createAgentApplication !== 'function' || typeof openAgentDatabase !== 'function')
  throw new Error('AGENT_ARTIFACT_ENTRY_INCOMPLETE');`,
        ],
        { cwd: consumer, stdio: 'pipe' },
      );
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  }
  assertResolvable(path.join(packageRoot, 'dist'));
  const exports = Object.fromEntries(
    Object.entries(manifest.exports).map(([name, file]) => {
      if (typeof file !== 'string' || !file.startsWith('./src/'))
        throw new Error('AGENT_EXPORT_UNSUPPORTED:' + name);
      const target = file.replace('./src/', './dist/').replace(/\.tsx?$/, '');
      return [name, { types: target + '.d.ts', import: target + '.js', default: target + '.js' }];
    }),
  );
  const artifact = {
    name: manifest.name,
    version: manifest.version,
    license: manifest.license,
    private: true,
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    exports,
    dependencies,
    peerDependencies,
    files: ['dist', 'miao-artifact.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
  };
  const license = readFileSync(path.join(workspace, 'LICENSE'));
  writeFileSync(path.join(packageRoot, 'LICENSE'), license);
  files['LICENSE'] = sha(license);
  const notices = readFileSync(path.join(workspace, 'THIRD_PARTY_NOTICES.md'));
  writeFileSync(path.join(packageRoot, 'THIRD_PARTY_NOTICES.md'), notices);
  files['THIRD_PARTY_NOTICES.md'] = sha(notices);
  const packageText = JSON.stringify(artifact, null, 2) + '\n';
  writeFileSync(path.join(packageRoot, 'package.json'), packageText);
  files['package.json'] = sha(packageText);
  writeFileSync(
    path.join(packageRoot, 'miao-artifact.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        name: manifest.name,
        version: manifest.version,
        sourceHash: sourceDigest,
        typechecker: { name: 'typescript', version: ts.version },
        builder: { name: 'tsup', version: tsupVersion },
        patches,
        files,
      },
      null,
      2,
    ) + '\n',
  );
  execFileSync(bun, ['pm', 'pack', '--destination', staging], { cwd: packageRoot, stdio: 'pipe' });
  const archive = readdirSync(staging).find((file) => file.endsWith('.tgz'));
  if (!archive) throw new Error('AGENT_ARCHIVE_NOT_CREATED');
  smokeConsumer(path.join(staging, archive));
  writeFileSync(
    path.join(staging, 'artifact-release.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        name: manifest.name,
        version: manifest.version,
        sourceHash: sourceDigest,
        archive,
        sha256: sha(readFileSync(path.join(staging, archive))),
      },
      null,
      2,
    ) + '\n',
  );
  mkdirSync(path.dirname(output), { recursive: true });
  renameSync(staging, output);
  console.log(
    JSON.stringify({
      directory: output,
      version: manifest.version,
      sourceHash: sourceDigest,
      archive,
    }),
  );
} finally {
  rmSync(staging, { recursive: true, force: true });
}
