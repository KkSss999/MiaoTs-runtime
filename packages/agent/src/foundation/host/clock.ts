// Framework dependency slice; preserves legacy persisted shapes during adoption.
/** Injected time source. Persisted records must never be stamped from a model or a payload. */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
