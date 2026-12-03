// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { createHash } from 'node:crypto';

/** Deterministic JSON: object keys are sorted so two equal values hash equally. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + stableStringify(record[key]))
      .join(',') +
    '}'
  );
}

/** SHA-256 of the canonical JSON form. Journal hashes are evidence, not encryption. */
export function hashOf(value: unknown): string {
  const hash = createHash('sha256');
  const write = (item: unknown): void => {
    if (typeof item === 'string' && item.length > 4096 && !/["\\\p{Cc}\p{Cs}]/u.test(item)) {
      hash.update('"').update(item).update('"');
    } else if (!item || typeof item !== 'object') hash.update(JSON.stringify(item) ?? 'null');
    else if (Array.isArray(item)) {
      hash.update('[');
      for (let i = 0; i < item.length; i++) {
        if (i) hash.update(',');
        if (i in item) write(item[i]);
      }
      hash.update(']');
    } else {
      hash.update('{');
      let first = true;
      for (const key of Object.keys(item).sort()) {
        if (!first) hash.update(',');
        first = false;
        hash.update(JSON.stringify(key)).update(':');
        write((item as Record<string, unknown>)[key]);
      }
      hash.update('}');
    }
  };
  write(value);
  return hash.digest('hex');
}
