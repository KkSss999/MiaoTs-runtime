import { defineConfig } from 'tsup';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  dependencies?: Record<string, string>;
};

/**
 * Primary library build. The release packager overrides outDir to stage the
 * exact same multi-entry build inside the immutable artifact directory.
 */
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'core/index': 'src/core/index.ts',
    'model/native/index': 'src/model/native/index.ts',
    'contracts/index': 'src/contracts/index.ts',
    'context/index': 'src/context/index.ts',
    'harness/index': 'src/harness/index.ts',
    'native-tools/index': 'src/native-tools/index.ts',
    'plugins/index': 'src/plugins/index.ts',
    'plugins/node': 'src/plugins/node.ts',
    'client/index': 'src/client/index.ts',
    'server/index': 'src/server/index.ts',
    'file-exec/index': 'src/file-exec/index.ts',
    'skills/index': 'src/skills/index.ts',
  },
  outDir: 'dist',
  format: ['esm'],
  target: 'es2022',
  platform: 'node',
  // tsup 9 strips every `node:` prefix by default. `node:sqlite` has no bare alias, so the
  // stripped `sqlite` does not resolve and the packaged entries cannot be imported at all.
  removeNodeProtocol: false,
  dts: true,
  sourcemap: false,
  clean: true,
  splitting: true,
  external: Object.keys(manifest.dependencies ?? {}),
});
