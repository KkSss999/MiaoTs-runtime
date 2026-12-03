import { createHash } from 'node:crypto';
import { expect, it } from './vitest-compat';
import { canonical, contextHash } from '../src/context/fingerprint';

it('preserves persisted canonical hashes without constructing another full image-bearing string', () => {
  const sparse = new Array<unknown>(3);
  sparse[0] = undefined;
  sparse[2] = null;
  const examples = [
    null,
    undefined,
    sparse,
    {
      z: undefined,
      a: [true, false, '中文 😀', '\ud800', 'quote"', 'slash\\', 'line\n', '\u0000'],
    },
    { content: [{ type: 'image', data: 'a'.repeat(2 * 1024 * 1024), mimeType: 'image/png' }] },
  ];
  for (const value of examples)
    expect(contextHash(value)).toBe(createHash('sha256').update(canonical(value)).digest('hex'));
});
