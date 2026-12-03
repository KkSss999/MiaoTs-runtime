import { describe, expect, it, vi } from './vitest-compat';
import { KeyedSerialQueue } from '../src/runtime/keyed-serial';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}

describe('keyed serial queue', () => {
  it('starts the next task for a key only after the previous one settles', async () => {
    const queue = new KeyedSerialQueue<string>();
    const order: string[] = [];
    const held = gate();
    const first = queue.run('s', async () => {
      order.push('first:start');
      await held.promise;
      order.push('first:end');
    });
    const second = queue.run('s', async () => {
      order.push('second');
    });

    await vi.waitFor(() => expect(order).toEqual(['first:start']));
    held.release();
    await Promise.all([first, second]);

    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  it('keeps different keys independent and lets the queue continue after a failure', async () => {
    const queue = new KeyedSerialQueue<string>();
    const order: string[] = [];
    const failing = queue.run('s', async () => {
      order.push('fail');
      throw new Error('boom');
    });
    const afterFailure = queue.run('s', async () => {
      order.push('after');
    });
    const other = queue.run('other', async () => {
      order.push('other');
    });

    await expect(failing).rejects.toThrow('boom');
    await Promise.all([afterFailure, other]);

    // Different keys may interleave; the same key must stay in call order.
    expect(order.indexOf('fail')).toBeLessThan(order.indexOf('after'));
    expect(order).toContain('other');
    expect(queue.size()).toBe(0);
  });
});
