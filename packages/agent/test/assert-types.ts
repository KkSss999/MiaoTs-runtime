/**
 * Type assertions that hold, or fail the build.
 *
 * `expectTypeOf` used to be an empty implementation, so a suite could assert a member's type and
 * pass whatever the declaration said. It is a compile-time check: the assertions only mean anything
 * in a file `tsc` reads, which is why they live in `*.types.ts` files that `tsconfig.json` includes.
 */

/** True only when `X` and `Y` are the same type, so `string` never satisfies `'a' | 'b'`. */
type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;

/** Assignability one way, for `toMatchTypeOf`, where a narrower value is what is being checked. */
type Extends<X, Y> = X extends Y ? true : false;

/**
 * The constraint a wrong assertion runs into. It is a *type parameter* constraint, not a return
 * type: calling a method that returns an error object is still legal, while passing a type
 * argument that violates the constraint is the compile error we want.
 */
type Mismatch<Actual, Expected> = {
  readonly __notTheTypeYouAsserted: { actual: Actual; expected: Expected };
};

// Each type parameter is only read through its constraint, which the unused-variable rule cannot
// see, so they carry the underscore it expects.
export interface TypeAssertion<T> {
  /** Fails the build unless the actual type and the asserted one are identical. */
  toEqualTypeOf<
    _Expected extends (Equal<T, _Expected> extends true ? unknown : Mismatch<T, _Expected>),
  >(): void;
  /** Fails the build unless the actual type is assignable to the asserted one. */
  toMatchTypeOf<
    _Expected extends (Extends<T, _Expected> extends true ? unknown : Mismatch<T, _Expected>),
  >(): void;
  not: {
    toEqualTypeOf<
      _Expected extends (Equal<T, _Expected> extends true ? Mismatch<T, _Expected> : unknown),
    >(): void;
  };
}

/** A no-op at runtime: the whole assertion is the return type the compiler checks. */
export function expectTypeOf<T>(_value?: T): TypeAssertion<T> {
  const assertion = {
    toEqualTypeOf: () => undefined,
    toMatchTypeOf: () => undefined,
    get not() {
      return { toEqualTypeOf: () => undefined };
    },
  };
  return assertion as unknown as TypeAssertion<T>;
}
