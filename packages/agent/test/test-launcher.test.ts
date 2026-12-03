import { expect, it } from 'bun:test';
import { testLaunchOptions } from '../scripts/run-tests';

it('only applies the SQLite workaround on WSL2', () => {
  const input = { env: {}, args: ['--changed'], sharedMemoryAvailable: true };
  expect(
    testLaunchOptions({ ...input, platform: 'linux', release: '5.15.0-microsoft-standard-WSL2' }),
  ).toEqual({ env: { TMPDIR: '/dev/shm' }, args: ['--timeout=20000', '--changed'] });
  for (const platform of ['darwin', 'win32', 'linux'] as const)
    expect(testLaunchOptions({ ...input, platform, release: 'ordinary-kernel' })).toEqual({
      env: {},
      args: ['--changed'],
    });
});

it('preserves explicit temporary directories and timeouts on WSL2', () => {
  const input = {
    platform: 'linux' as const,
    release: 'microsoft',
    env: { TMPDIR: '/custom' },
    args: ['--timeout=30000', '--watch'],
    sharedMemoryAvailable: true,
  };
  expect(testLaunchOptions(input)).toEqual({ env: input.env, args: input.args });
  expect(testLaunchOptions({ ...input, env: {}, args: [], sharedMemoryAvailable: false })).toEqual({
    env: {},
    args: ['--timeout=20000'],
  });
});
