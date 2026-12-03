import { createHash, type Hash } from 'node:crypto';
import type { AgentTool } from '../core';

/** Persisted identity algorithm: key sorting and undefined handling must not drift. */
export function canonical(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
    .join(',')}}`;
}
function writeCanonical(hash: Hash, item: unknown): void {
  if (item === undefined) {
    hash.update('null');
    return;
  }
  if (typeof item === 'string' && !/["\\\p{Cc}\p{Cs}]/u.test(item)) {
    hash.update('"');
    hash.update(item);
    hash.update('"');
    return;
  }
  if (item === null || typeof item !== 'object') {
    hash.update(JSON.stringify(item));
    return;
  }
  if (Array.isArray(item)) {
    hash.update('[');
    for (let index = 0; index < item.length; index++) {
      if (index) hash.update(',');
      if (index in item) writeCanonical(hash, item[index]);
    }
    hash.update(']');
    return;
  }
  const object = item as Record<string, unknown>;
  hash.update('{');
  const keys = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort();
  keys.forEach((key, index) => {
    if (index) hash.update(',');
    hash.update(JSON.stringify(key));
    hash.update(':');
    writeCanonical(hash, object[key]);
  });
  hash.update('}');
}
export function contextHash(value: unknown): string {
  const hash = createHash('sha256');
  writeCanonical(hash, value);
  return hash.digest('hex');
}
/** Hash an array projection without retaining the decoded archived prefix. */
export function contextArrayHash<T>(
  values: readonly T[],
  count: number,
  project: (value: T) => unknown,
): string {
  const hash = createHash('sha256').update('[');
  for (let i = 0; i < count; i++) {
    if (i) hash.update(',');
    if (i in values) writeCanonical(hash, project(values[i]!));
  }
  return hash.update(']').digest('hex');
}
export function toolsFingerprint(
  tools: readonly Pick<AgentTool, 'name' | 'description' | 'parameters'>[],
): string {
  return contextHash(
    [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, description, parameters }) => ({ name, description, parameters })),
  );
}
