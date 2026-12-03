import { z } from 'zod';
export const AtomicStatusSchema = z.enum(['returned', 'failed', 'partial', 'unknown', 'pending']);
export const AtomicEffectSchema = z.enum([
  'observed',
  'committed',
  'selected',
  'queued',
  'not_applied',
  'partial',
  'unknown',
]);
type AtomicStatus = z.infer<typeof AtomicStatusSchema>;
type AtomicEffect = z.infer<typeof AtomicEffectSchema>;
/** Issued by the operation authority, bound to this invocation and result schema version. */
export interface EffectReceipt {
  id: string;
  tool: string;
  schemaId: string;
  resultVersion: number;
  status: AtomicStatus;
  effect: AtomicEffect;
  valid: boolean;
  issues: string[];
  dataDigest: string;
  businessOutcome: 'unverified';
  references?: Array<{ field: string; value: string | number | boolean }>;
}
export type AtomicHostReceipt = EffectReceipt;
