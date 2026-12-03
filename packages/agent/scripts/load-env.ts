import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/**
 * Load local (gitignored) env files before reading provider keys.
 *
 * Order: real environment variables always win; then `.env.local`, then
 * `.env`. This lets developers/verifiers drop `OPENROUTER_API_KEY` into
 * `.env.local` once and have every live smoke / E2E pick it up.
 */
export function loadLocalEnv(): void {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, '..', '..', '..');
  for (const file of ['.env.local', '.env']) {
    const candidate = path.join(root, file);
    if (!existsSync(candidate)) continue;
    try {
      process.loadEnvFile(candidate);
    } catch {
      /* ignore malformed env files */
    }
  }
}
