// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { VersionRefSchema } from '../changes';

/** Shared wire data. Framework instances, functions, buffers and undefined are not wire values. */
export type ExecutionJson =
  | null
  | boolean
  | number
  | string
  | ExecutionJson[]
  | { [key: string]: ExecutionJson };

/** Validate JSON in one bounded pass, then copy once. Recursive unions speculatively
 * parsed every object through every primitive branch on each IPC hop. */
export const ExecutionJsonSchema: z.ZodType<ExecutionJson> = z
  .custom<ExecutionJson>(
    (value) => {
      try {
        assertExecutionWireValue(value);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'EXECUTION_WIRE_VALUE' },
  )
  .transform((value) => structuredClone(value));

export const ExecutionJsonObjectSchema = z.record(z.string(), ExecutionJsonSchema);

export const ExecutionIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value === value.trim(), 'Identity must have canonical whitespace');

export const ExecutionDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const ExecutionTimeSchema = z.number().int().nonnegative().safe();

/** Resolver checks access, ownership and bytes/hash on every read. A reference is not a grant. */
export const ExecutionResourceRefSchema = z
  .object({
    resource: z
      .string()
      .min(3)
      .max(2048)
      .regex(/^[a-z][a-z0-9+.-]*:/),
    version: VersionRefSchema,
    contentType: z.string().min(1).max(200),
    bytes: z.number().int().nonnegative().safe(),
  })
  .strict();

export type ExecutionResourceRef = z.infer<typeof ExecutionResourceRefSchema>;

export const ExecutionFailureSchema = z
  .object({
    code: ExecutionIdentifierSchema,
    message: z.string().trim().min(1).max(1000),
    evidence: ExecutionResourceRefSchema.optional(),
  })
  .strict();

export const ExecutionPayloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('inline'), value: ExecutionJsonSchema }).strict(),
  z.object({ kind: z.literal('reference'), reference: ExecutionResourceRefSchema }).strict(),
]);

export type ExecutionPayload = z.infer<typeof ExecutionPayloadSchema>;

/** Bounded JSON validation at an IPC/untrusted persistence boundary. */
export function assertExecutionWireValue(input: unknown): asserts input is ExecutionJson {
  const stack: Array<{ value: unknown; depth: number; leaving?: boolean }> = [
    { value: input, depth: 0 },
  ];
  const ancestors = new WeakSet<object>();
  let nodes = 0;
  while (stack.length) {
    const { value, depth, leaving } = stack.pop()!;
    if (leaving) {
      ancestors.delete(value as object);
      continue;
    }
    if (++nodes > 100_000 || depth > 32)
      throw new Error(
        `EXECUTION_WIRE_LIMIT: ${nodes > 100_000 ? `${nodes} JSON values (limit 100000)` : `depth ${depth} (limit 32)`}`,
      );
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'string') {
      if (value.length > 2_097_152)
        throw new Error(
          `EXECUTION_WIRE_LIMIT: string of ${value.length} characters (limit 2097152)`,
        );
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) continue;
    if (typeof value !== 'object') throw new Error('EXECUTION_WIRE_VALUE');
    if (ancestors.has(value)) throw new Error('EXECUTION_WIRE_CYCLIC_OBJECT');
    ancestors.add(value);
    stack.push({ value, depth, leaving: true });
    if (Object.getOwnPropertySymbols(value).length) throw new Error('EXECUTION_WIRE_VALUE');
    if (Array.isArray(value)) {
      if (value.length > 10_000)
        throw new Error(`EXECUTION_WIRE_LIMIT: array of ${value.length} items (limit 10000)`);
      const descriptors = Object.getOwnPropertyDescriptors(value);
      if (Object.keys(descriptors).length !== value.length + 1)
        throw new Error('EXECUTION_WIRE_ARRAY_PROPERTIES');
      for (let index = 0; index < value.length; index++) {
        const descriptor = descriptors[String(index)];
        if (!descriptor || !('value' in descriptor))
          throw new Error('EXECUTION_WIRE_ACCESSOR_OR_SPARSE_ARRAY');
        stack.push({ value: descriptor.value, depth: depth + 1 });
      }
    } else {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null)
        throw new Error('EXECUTION_WIRE_INSTANCE');
      const descriptors = Object.getOwnPropertyDescriptors(value);
      if (Object.keys(descriptors).length > 2048)
        throw new Error(
          `EXECUTION_WIRE_LIMIT: object with ${Object.keys(descriptors).length} fields (limit 2048)`,
        );
      if (Object.hasOwn(descriptors, '__proto__')) throw new Error('EXECUTION_WIRE_VALUE');
      for (const descriptor of Object.values(descriptors)) {
        if (!('value' in descriptor)) throw new Error('EXECUTION_WIRE_ACCESSOR');
        stack.push({ value: descriptor.value, depth: depth + 1 });
      }
    }
  }
  const bytes = new TextEncoder().encode(JSON.stringify(input)).byteLength;
  if (bytes > 4_194_304) throw new Error(`EXECUTION_WIRE_LIMIT: ${bytes} bytes (limit 4194304)`);
}

/**
 * Serialize plain data for an execution wire field.
 *
 * `JSON.stringify` keeps an own `"__proto__"` key, and `assertExecutionWireValue` rejects it on
 * purpose: a JSON key with that spelling is a prototype-pollution hazard, never business data.
 * Page-derived or provider-derived objects can contain it, so normalize it away here instead of
 * letting a tool result break the whole executor channel.
 */
export function toExecutionJson(value: unknown): ExecutionJson {
  const parsed = JSON.parse(JSON.stringify(value ?? null)) as ExecutionJson;
  const strip = (node: ExecutionJson): void => {
    if (Array.isArray(node)) {
      for (const item of node) strip(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (Object.hasOwn(node, '__proto__'))
      delete (node as Record<string, ExecutionJson>)['__proto__'];
    for (const child of Object.values(node)) strip(child);
  };
  strip(parsed);
  assertExecutionWireValue(parsed);
  return parsed;
}

export function parseExecutionWire<T>(schema: z.ZodType<T>, input: unknown): T {
  assertExecutionWireValue(input);
  return schema.parse(input);
}
