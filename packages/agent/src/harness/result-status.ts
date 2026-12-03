import type { ResultStatus } from '../contracts/capabilities';

/** Execution status only. Receipt authenticity and business success have separate authorities. */
export function toolResultStatus(result: unknown, isError?: boolean): ResultStatus {
  if (!result || typeof result !== 'object') return isError ? 'unknown' : 'returned';
  const root = result as Record<string, unknown>;
  const details =
    root.details && typeof root.details === 'object'
      ? (root.details as Record<string, unknown>)
      : root;
  if (['returned', 'failed', 'partial', 'unknown', 'pending'].includes(String(details.status)))
    return details.status as ResultStatus;
  if (details.effect === 'unknown') return 'unknown';
  if (details.effect === 'not_applied') return 'failed';
  if (isError || root.isError === true) return 'unknown';
  return 'returned';
}
