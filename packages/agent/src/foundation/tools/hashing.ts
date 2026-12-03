// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { createHash } from 'node:crypto';

/** Sort object keys, while preserving array order (message content order matters). */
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

export function contextHash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
export function toolsFingerprint(
  tools: readonly { name: string; description: string; parameters: unknown }[],
): string {
  return contextHash(
    [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, description, parameters }) => ({ name, description, parameters })),
  );
}
