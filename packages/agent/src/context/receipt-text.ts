import type { AgentToolResult } from '../core/protocol';

function detailsOf(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const root = result as Record<string, unknown>,
    details = 'details' in root ? root.details : root;
  return details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : undefined;
}
/** Display a receipt already issued by its service. This projector never verifies or signs it. */
export function effectReceiptText(result: AgentToolResult<unknown>): string | undefined {
  const details = detailsOf(result),
    legacy = details?.atomicReceipt;
  if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
    const value = legacy as Record<string, unknown>;
    const metadata = Object.fromEntries(
      [
        'id',
        'tool',
        'schemaId',
        'resultVersion',
        'status',
        'effect',
        'valid',
        'issues',
        'dataDigest',
        'businessOutcome',
      ]
        .filter((key) => Object.hasOwn(value, key))
        .map((key) => [key, value[key]]),
    );
    return JSON.stringify({ atomicReceipt: metadata });
  }
  // Legacy persisted receipts are display-only; neither schema grants trusted provenance.
  if (
    (details?.schema !== 'miao.file-exec.result/1' &&
      details?.schema !== 'miao.sandbox.result/1') ||
    !details.receipt ||
    typeof details.receipt !== 'object'
  )
    return undefined;
  return JSON.stringify({
    schema: details.schema,
    operationId: details.operationId,
    callId: details.callId,
    leaseId: details.leaseId,
    generation: details.generation,
    tool: details.tool,
    status: details.status,
    effect: details.effect,
    receipt: details.receipt,
  });
}
