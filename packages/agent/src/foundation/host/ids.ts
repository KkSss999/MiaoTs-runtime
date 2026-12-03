// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { randomUUID } from 'node:crypto';

/** Namespaced identifier source. Identifiers are produced by the Host, never by a payload. */
export interface IdSource {
  next(namespace: string): string;
}

const NAMESPACE = /^[a-z][a-z0-9-]{0,39}$/;

export function createIdSource(generate: () => string = randomUUID): IdSource {
  return {
    next(namespace) {
      if (!NAMESPACE.test(namespace)) throw new Error('HOST_ID_NAMESPACE_INVALID');
      return namespace + '-' + generate();
    },
  };
}
