import { existsSync, readFileSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';

/**
 * WSL2 keeps /tmp on the ext4 virtual disk, where an SQLite fsync costs 100ms+.
 * Every SQLite-backed test would then exhaust `testTimeout`, so route temporary
 * files to tmpfs and avoid contention between workers there. An explicit
 * TMPDIR or VITEST_MAX_WORKERS from the caller always wins.
 */
function runningOnWsl2(): boolean {
  if (process.platform !== 'linux' || !existsSync('/proc/sys/kernel/osrelease')) return false;
  return /microsoft/i.test(readFileSync('/proc/sys/kernel/osrelease', 'utf8'));
}

const wsl2 = runningOnWsl2();
if (wsl2 && !process.env.TMPDIR && existsSync('/dev/shm')) process.env.TMPDIR = '/dev/shm';

const requestedMaxWorkers = process.env.VITEST_MAX_WORKERS
  ? Number(process.env.VITEST_MAX_WORKERS)
  : undefined;
const maxWorkers = requestedMaxWorkers ?? (wsl2 ? 1 : undefined);

export default defineConfig({
  test: {
    environment: 'node',
    pool: 'threads',
    maxWorkers,
    include: ['test/**/*.test.ts'],
    exclude: [...configDefaults.exclude],
    testTimeout: 20_000,
  },
});
