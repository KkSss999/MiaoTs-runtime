/**
 * The test API these suites use, on Bun's built-in runner.
 *
 * `bun:test` already provides every assertion, mock and fake-timer call used here, so this module
 * only renames them back to the `vitest` surface the files were written against. One member has no
 * equivalent: `vi.waitFor`, implemented as polling below. `expectTypeOf` is a compile-time check
 * and lives in `assert-types.ts`, where it is not tied to a runner.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect as bunExpect,
  it,
  jest,
  mock,
  spyOn,
  test,
} from 'bun:test';

export { afterAll, afterEach, beforeAll, beforeEach, describe, it, jest, mock, spyOn, test };

/**
 * `bun:test`'s `toMatchObject` replaces every field matched by an asymmetric matcher with `{}` in
 * the *received* value, so evidence inspected afterwards is corrupted: a request body asserted with
 * `expect.any(Array)` comes back with an empty array, and a replayed signature is gone. (bun 1.4.4.)
 * Matching against a copy keeps the caller's value intact whatever the matcher does to its own.
 *
 * A bun matcher reads the received value from its assertion, not from its arguments, so the
 * comparison must run on an assertion built from the copy. Passing the copy as an argument would
 * compare the actual value with a copy of itself and always pass.
 */
function copyForMatch(value: unknown): unknown {
  // `structuredClone` drops the own fields an Error carries (`code`, `effect`), and those are
  // exactly what a rejection is asserted on. Keep the prototype so subclass getters still answer.
  if (value instanceof Error) {
    const copy = Object.create(Object.getPrototypeOf(value)) as Error;
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if ('value' in descriptor) descriptor.value = copyForMatch(descriptor.value);
      Object.defineProperty(copy, key, descriptor);
    }
    return copy;
  }
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function matchCopy(received: unknown, expected: unknown): unknown {
  return bunExpect(copyForMatch(received)).toMatchObject(expected);
}

/** The value `expect(promise).resolves` or `.rejects` hands to its assertion. */
async function settled(promise: unknown, mode: 'resolves' | 'rejects'): Promise<unknown> {
  let value: unknown;
  try {
    value = await promise;
  } catch (error) {
    if (mode === 'rejects') return error;
    throw error;
  }
  if (mode === 'resolves') return value;
  throw new Error('expected the promise to reject, but it resolved');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BunAssertion = any;

/** One assertion that matches a copy, so a match never rewrites the caller's evidence. */
function matchOnCopy(assertion: BunAssertion, received: () => Promise<unknown> | unknown) {
  Object.defineProperty(assertion, 'toMatchObject', {
    configurable: true,
    value: async (expected: unknown) => matchCopy(await received(), expected),
  });
  return assertion;
}

/** bun's own `resolves`/`rejects` getter; it tracks which chain the assertion is on. */
function settledGetter(assertion: BunAssertion, mode: 'resolves' | 'rejects'): () => unknown {
  for (let proto = Object.getPrototypeOf(assertion); proto; proto = Object.getPrototypeOf(proto)) {
    const get = Object.getOwnPropertyDescriptor(proto, mode)?.get;
    if (get) return () => get.call(assertion);
  }
  throw new Error(`bun:test has no ${mode} assertion`);
}

export const expect = new Proxy(bunExpect, {
  apply: (target, _self, [actual]: [unknown]) => {
    const assertion: BunAssertion = target(actual);
    if (!assertion.toMatchObject) return assertion;
    // A direct assertion stays synchronous: an unawaited rejection would let a mismatch pass.
    Object.defineProperty(assertion, 'toMatchObject', {
      configurable: true,
      value: (expected: unknown) => matchCopy(actual, expected),
    });
    for (const mode of ['resolves', 'rejects'] as const) {
      const native = settledGetter(assertion, mode);
      Object.defineProperty(assertion, mode, {
        configurable: true,
        get: () => matchOnCopy(native(), () => settled(actual, mode)),
      });
    }
    return assertion;
  },
});

/* Same shape as vitest's Mock: the arguments and result are free-form. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseFunction = (...args: any[]) => any;

/** `vi.fn()` with no implementation still returns a callable mock. */
const fn = (implementation?: LooseFunction) => mock(implementation ?? (() => undefined));

/** Poll until the callback stops throwing, then return its value. */
async function waitFor<T>(
  callback: () => T | Promise<T>,
  options: { timeout?: number; interval?: number } = {},
): Promise<T> {
  const deadline = Date.now() + (options.timeout ?? 1000);
  let last: unknown;
  for (;;) {
    try {
      return await callback();
    } catch (error) {
      last = error;
    }
    if (Date.now() >= deadline) throw last;
    await new Promise((resolve) => setTimeout(resolve, options.interval ?? 50));
  }
}

/** Re-exported so a suite keeps one import surface; the assertions are the real ones. */
export { expectTypeOf } from './assert-types';
export type { TypeAssertion } from './assert-types';

export const vi = {
  fn,
  spyOn,
  waitFor,
  useFakeTimers: jest.useFakeTimers,
  useRealTimers: jest.useRealTimers,
  advanceTimersByTime: jest.advanceTimersByTime,
  getTimerCount: jest.getTimerCount,
  restoreAllMocks: jest.restoreAllMocks,
};
