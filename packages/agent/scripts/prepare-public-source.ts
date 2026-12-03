import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Create a new source-only tree from the reviewed allowlist; never copy the private Git history. */
export function preparePublicSource(
  source: string,
  output: string,
): { directory: string; files: number } {
  const root = realpathSync(source);
  const destination = path.resolve(output);
  const parent = realpathSync(path.dirname(destination));
  const actualDestination = path.join(parent, path.basename(destination));
  const relative = path.relative(root, actualDestination);
  if (
    !relative ||
    (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
  )
    throw new Error('PUBLIC_SOURCE_OUTPUT_INSIDE_CHECKOUT');
  if (existsSync(destination)) throw new Error('PUBLIC_SOURCE_OUTPUT_EXISTS');
  const entries = readFileSync(path.join(root, 'SOURCE_ALLOWLIST.txt'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean);
  if (new Set(entries).size !== entries.length) throw new Error('PUBLIC_SOURCE_DUPLICATE_PATH');
  for (const entry of entries) {
    const parts = entry.split('/');
    if (
      path.isAbsolute(entry) ||
      parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\')) ||
      parts.some((part) =>
        [
          '.git',
          '.cursor',
          '.codex',
          'node_modules',
          'dist',
          'archive',
          'reference',
          'artifacts',
        ].includes(part),
      ) ||
      ['AGENTS.md', 'PUBLIC_RELEASE_CHECKLIST.md', 'nodo.md'].includes(entry) ||
      /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|[^/]+\.(?:sqlite(?:-.*)?|db|key|pem|p12|pfx))$/i.test(
        entry,
      )
    )
      throw new Error(`PUBLIC_SOURCE_PATH_FORBIDDEN:${entry}`);
    let current = root;
    for (const part of parts) {
      current = path.join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error(`PUBLIC_SOURCE_SYMLINK:${entry}`);
    }
    if (!lstatSync(current).isFile()) throw new Error(`PUBLIC_SOURCE_NOT_FILE:${entry}`);
  }
  if (!['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'].every((name) => entries.includes(name)))
    throw new Error('PUBLIC_SOURCE_DOCS_MISSING');

  mkdirSync(actualDestination);
  try {
    for (const entry of entries) {
      const target = path.join(actualDestination, ...entry.split('/'));
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(path.join(root, ...entry.split('/')), target);
    }
  } catch (error) {
    rmSync(actualDestination, { recursive: true, force: true });
    throw error;
  }
  return { directory: actualDestination, files: entries.length };
}

if (import.meta.main) {
  const option = process.argv.indexOf('--out');
  const output = option >= 0 ? process.argv[option + 1] : undefined;
  if (!output) throw new Error('Usage: bun run public:prepare --out <new-directory>');
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  console.log(JSON.stringify(preparePublicSource(source, output)));
}
