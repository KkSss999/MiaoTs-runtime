import { z } from 'zod';
import { AtomicStatusSchema, AtomicEffectSchema, type EffectReceipt } from './result';
import { officialToolContract } from './official-tools';

export { AtomicStatusSchema, AtomicEffectSchema } from './result';
export type AtomicStatus = z.infer<typeof AtomicStatusSchema>;
export type AtomicEffect = z.infer<typeof AtomicEffectSchema>;
export type AtomicHostReceipt = EffectReceipt;
const receipt = z
  .object({
    id: z.string().min(1),
    tool: z.string().min(1),
    schemaId: z.literal('miao.file-exec.result/1'),
    resultVersion: z.literal(1),
    status: AtomicStatusSchema,
    effect: AtomicEffectSchema,
    valid: z.boolean(),
    issues: z.array(z.string()),
    dataDigest: z.string().regex(/^[a-f0-9]{64}$/),
    businessOutcome: z.literal('unverified'),
  })
  .passthrough();
const nativeResult = z
  .object({
    schema: z.literal('miao.file-exec.result/1'),
    operationId: z.string().min(1),
    tool: z.enum(['exec', 'file_read', 'file_write', 'file_edit']),
    status: AtomicStatusSchema,
    effect: AtomicEffectSchema,
    receipt,
  })
  .passthrough()
  .superRefine((result, context) => {
    if (
      result.receipt.tool !== result.tool ||
      result.receipt.status !== result.status ||
      result.receipt.effect !== result.effect
    )
      context.addIssue({
        code: 'custom',
        path: ['receipt'],
        message: 'Receipt and execution result disagree.',
      });
  });
export interface AtomicResultDefinition {
  readonly schemaId: string;
  readonly version: number;
  readonly schema: z.ZodTypeAny;
  readonly evidence: readonly string[];
  readonly classify: (data: any, input?: any) => AtomicStatus;
  readonly effect: AtomicEffect;
}
/** Metadata and structural reading only; receipt authority is the actual operation service. */
export function atomicResultContract(name: string): AtomicResultDefinition | null {
  const contract = officialToolContract(name);
  return contract
    ? Object.freeze({
        schemaId: contract.resultSchemaId,
        version: contract.resultVersion,
        schema: nativeResult,
        evidence: Object.freeze(['receipt']),
        classify: (data: { status: AtomicStatus }) => data.status,
        effect: 'unknown' as const,
      })
    : null;
}
export function inspectAtomicResult(
  name: string,
  data: unknown,
  _input?: unknown,
): {
  status: AtomicStatus;
  valid: boolean;
  issues: string[];
  effect: AtomicEffect;
  schemaId: string;
  evidence: string[];
} | null {
  const contract = atomicResultContract(name);
  if (!contract) return null;
  const parsed = nativeResult.safeParse(data);
  if (!parsed.success)
    return {
      status: 'unknown',
      valid: false,
      issues: parsed.error.issues.map((issue) => issue.message).slice(0, 12),
      effect: 'unknown',
      schemaId: contract.schemaId,
      evidence: [],
    };
  return {
    status: parsed.data.status,
    effect: parsed.data.effect,
    valid: true,
    issues: [],
    schemaId: contract.schemaId,
    evidence: ['receipt'],
  };
}
/** Exceptions cannot prove an undispatched operation or undo an applied effect. */
export function inspectAtomicError(
  name: string,
  _error: unknown,
  _input?: unknown,
): ReturnType<typeof inspectAtomicResult> {
  const contract = atomicResultContract(name);
  return contract
    ? {
        status: 'unknown',
        valid: false,
        issues: ['Operation outcome requires service reconciliation.'],
        effect: 'unknown',
        schemaId: contract.schemaId,
        evidence: [],
      }
    : null;
}
export function atomicReferences(
  data: unknown,
): Array<{ field: string; value: string | number | boolean }> {
  if (!data || typeof data !== 'object') return [];
  const object = data as Record<string, unknown>;
  return ['id', 'path', 'resource', 'version', 'operationId'].flatMap((field) => {
    const value = object[field];
    return typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
      ? [{ field, value }]
      : [];
  });
}
