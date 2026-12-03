import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from './vitest-compat';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const forbidden = /^@earendil-works\//;
function files(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? files(file) : file.endsWith('.ts') ? [file] : [];
  });
}
function imports(source: string, filename: string): string[] {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const modules: string[] = [];
  function visit(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      modules.push(node.moduleSpecifier.text);
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      modules.push(node.argument.literal.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      modules.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return modules;
}

describe('native model dependency boundary', () => {
  it('keeps every Miao source and script free of retired provider dependencies', () => {
    const violations = [
      ...files(path.join(root, 'src')),
      ...files(path.join(root, 'scripts')),
    ].flatMap((file) =>
      imports(fs.readFileSync(file, 'utf8'), file)
        .filter((module) => forbidden.test(module))
        .map((module) => ({ file: path.relative(root, file), module })),
    );
    expect(violations).toEqual([]);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const field of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      expect(Object.keys(manifest[field] ?? {}).filter((name) => forbidden.test(name))).toEqual([]);
    }
    expect(fs.readFileSync(path.resolve(root, '../../bun.lock'), 'utf8')).not.toMatch(
      /@earendil-works\//,
    );
  });

  it('keeps the native model public entry independent of product and shared tool implementations', () => {
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    };
    // TypeScript reports resolved file names with forward slashes, while `path.join` uses the
    // platform separator and Windows may differ in case; both sides are compared in one form.
    const canonical = (value: string) => {
      const normalized = path.resolve(value).replaceAll('\\', '/');
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    };
    const protocol = canonical(path.join(root, 'src/foundation/contracts/model-protocol.ts'));
    const nativeRoot = `${canonical(path.join(root, 'src/model/native'))}/`;
    const visited = new Set<string>(),
      violations: string[] = [];
    function inspect(file: string): void {
      if (visited.has(file)) return;
      visited.add(file);
      for (const module of imports(fs.readFileSync(file, 'utf8'), file)) {
        if (!module.startsWith('.')) {
          if (module !== 'typebox' && !module.startsWith('typebox/') && !module.startsWith('node:'))
            violations.push(module);
          continue;
        }
        const resolved = ts.resolveModuleName(module, file, options, ts.sys).resolvedModule
          ?.resolvedFileName;
        const target = resolved ? canonical(resolved) : undefined;
        // The protocol types live in the contract vocabulary. The public entry re-exports that one file.
        if (!target || (target !== protocol && !target.startsWith(nativeRoot)))
          throw new Error(`Native model import escaped its boundary: ${module}`);
        inspect(resolved!);
      }
    }
    inspect(path.join(root, 'src/model/native/index.ts'));
    expect(violations).toEqual([]);
    expect(visited.size).toBeGreaterThan(8);
  });
});
