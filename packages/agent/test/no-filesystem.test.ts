import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from './vitest-compat';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const forbidden = /^(?:node:)?(?:fs|child_process|worker_threads|vm)(?:\/|$)/;
// Explicit framework-owned OS adapters; no whole-directory exemption.
const osAdapters = new Map<string, ReadonlySet<string>>([
  ['src/file-exec/native.ts', new Set(['node:fs', 'node:fs/promises', 'node:child_process'])],
  ['src/file-exec/process.ts', new Set(['node:child_process'])],
  ['src/plugins/node-loader.ts', new Set(['node:fs/promises'])],
  ['src/skills/providers/node-filesystem.ts', new Set(['node:fs/promises'])],
  ['src/context-discovery/node-filesystem.ts', new Set(['node:fs/promises'])],
]);
function imports(source: string): string[] {
  const file = ts.createSourceFile('boundary.ts', source, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  function visit(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      names.push(node.moduleSpecifier.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      names.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return names.filter((name) => forbidden.test(name));
}
function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : entry.name.endsWith('.ts') ? [file] : [];
  });
}

describe('Host filesystem and process APIs stay inside explicit adapters', () => {
  it('rejects direct, re-exported, dynamic and CommonJS OS imports while allowing compression', () => {
    expect(
      imports(
        "import fs from 'node:fs'; export * from 'fs/promises'; const c = import('node:child_process'); const v = require('vm');",
      ),
    ).toEqual(['node:fs', 'fs/promises', 'node:child_process', 'vm']);
    expect(imports("import { brotliCompressSync } from 'node:zlib';")).toEqual([]);
  });
  it('keeps host filesystem/process imports inside explicitly listed adapters', () => {
    const offenders = sourceFiles(path.join(packageRoot, 'src')).flatMap((file) => {
      const relative = path.relative(packageRoot, file).split(path.sep).join('/');
      return imports(readFileSync(file, 'utf8'))
        .filter((name) => !osAdapters.get(relative)?.has(name))
        .map((name) => ({ file: relative, module: name }));
    });
    expect(offenders).toEqual([]);
  });
});
