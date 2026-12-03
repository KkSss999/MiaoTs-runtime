// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import type { VersionRef } from './changes';

export const OperationIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

/**
 * A read result names its source version, content type, coverage, truncation and cursor, so an
 * empty value is distinguishable from an unavailable one.
 */
export interface ReadMeta {
  readonly resource: string;
  readonly version: VersionRef | null;
  readonly contentType: string;
  readonly coverage: 'full' | 'partial';
  readonly truncated: boolean;
  readonly cursor: string | null;
}

export type ReadResult<T> =
  | ({ readonly state: 'ok' } & ReadMeta & { readonly value: T })
  | { readonly state: 'unavailable'; readonly code: string; readonly message: string };
