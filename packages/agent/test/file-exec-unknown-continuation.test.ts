import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from './vitest-compat';
import { NativeFileExecDriver } from '../src/file-exec/native';
import { WorkspaceFileExecService } from '../src/file-exec/service';
import type { WorkspaceFileExecDriver } from '../src/file-exec/driver';

it.each([true, false])(
  'continues only once the previous file operation has settled: %s',
  async (initiallySettled) => {
    const root = await mkdtemp(path.join(tmpdir(), 'miao-file-unknown-'));
    const native = new NativeFileExecDriver();
    let dispatched = 0;
    let drained = initiallySettled;
    const driver: WorkspaceFileExecDriver = {
      prepare: native.prepare.bind(native),
      availability: native.availability.bind(native),
      run: async () => {
        dispatched++;
        return {
          status: 'unknown',
          effect: 'unknown',
          settled: initiallySettled,
          error: { code: 'TEST_UNKNOWN', message: 'Outcome unavailable.' },
        };
      },
      drain: async () => drained,
    };
    const service = new WorkspaceFileExecService({ authorize: () => true, driver });
    const acquire = () =>
      service.acquire({
        subject: { id: 'test' },
        capability: { id: 'native', version: 1 },
        generation: 1,
        policy: { root, operations: ['file_write'], access: 'read-write' },
      });
    try {
      const firstLease = await acquire();
      const first = await firstLease.write(
        { path: 'a.txt', content: 'a' },
        { operationId: 'first' },
      );
      expect(first).toMatchObject({ status: 'unknown', effect: 'unknown' });
      const nextLease = await acquire();
      const second = await nextLease.write(
        { path: 'b.txt', content: 'b' },
        { operationId: 'second' },
      );
      if (initiallySettled) {
        expect(second).toMatchObject({ status: 'unknown', effect: 'unknown' });
        expect(dispatched).toBe(2);
        expect(
          await firstLease.write({ path: 'a.txt', content: 'a' }, { operationId: 'first' }),
        ).toBe(first);
        expect(await firstLease.release()).toMatchObject({
          released: true,
          unknownOperationIds: ['first'],
        });
      } else {
        expect(second).toMatchObject({
          effect: 'not_applied',
          error: { code: 'FILE_EXEC_RESOURCE_UNSETTLED' },
        });
        expect(dispatched).toBe(1);
        drained = true;
        expect(await firstLease.drain()).toMatchObject({ pendingOperationIds: [] });
        const third = await nextLease.write(
          { path: 'c.txt', content: 'c' },
          { operationId: 'third' },
        );
        expect(third).toMatchObject({ status: 'unknown', effect: 'unknown' });
        expect(dispatched).toBe(2);
      }
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
