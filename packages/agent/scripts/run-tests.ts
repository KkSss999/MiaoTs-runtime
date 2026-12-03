import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { release } from 'node:os';

/** Keep the WSL2 SQLite workaround out of the normal macOS and Windows test environments. */
export function testLaunchOptions(input: {
  platform: NodeJS.Platform;
  release: string;
  env: NodeJS.ProcessEnv;
  args: string[];
  sharedMemoryAvailable: boolean;
}) {
  const env = { ...input.env };
  const args = [...input.args];
  if (input.platform === 'linux' && /microsoft/i.test(input.release)) {
    if (!env.TMPDIR && input.sharedMemoryAvailable) env.TMPDIR = '/dev/shm';
    if (!args.some((arg) => arg === '--timeout' || arg.startsWith('--timeout=')))
      args.unshift('--timeout=20000');
  }
  return { env, args };
}

if (import.meta.main) {
  let sharedMemoryAvailable = false;
  if (process.platform === 'linux' && /microsoft/i.test(release())) {
    try {
      accessSync('/dev/shm', constants.W_OK);
      sharedMemoryAvailable = true;
    } catch {
      // Use the caller's temporary directory if shared memory is unavailable.
    }
  }
  const options = testLaunchOptions({
    platform: process.platform,
    release: release(),
    env: process.env,
    args: process.argv.slice(2),
    sharedMemoryAvailable,
  });
  const result = spawnSync(process.execPath, ['test', ...options.args], {
    env: options.env,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(result.error);
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
}
