import type { AgentToolResult } from '../core';
import { estimateMessageTokens, estimateTextTokens } from './estimate';
import { effectReceiptText } from './receipt-text';

/** Host-owned storage; implementations must bind every read/write to this session. */
export interface ContextResultStore {
  save(text: string): Promise<string>;
  read(id: string): Promise<string>;
  /** Images are kept beside text results so a screenshot never has to sit in the transcript. */
  saveImage?(base64: string, mimeType: string): Promise<string>;
  readImage?(id: string): Promise<{ base64: string; mimeType: string } | null>;
  readRequestImage?(id: string): Promise<{ base64: string; mimeType: string } | null>;
  /** True only when the matching Session-bound framework reader is actually offered. */
  recoveryAvailable?: boolean;
}
export function truncateToolText(text: string, limit: number, instruction: string): string {
  if (text.length <= limit) return text;
  const notice = `\n[truncated: totalChars=${text.length}; ${instruction}]\n`;
  const available = Math.max(0, limit - notice.length);
  const head = Math.floor(available * 0.8);
  const tail = available - head;
  return text.slice(0, head) + notice + (tail > 0 ? text.slice(-tail) : '');
}
export async function spillToolResult(
  result: AgentToolResult<unknown>,
  toolName: string,
  store?: ContextResultStore,
  maxInlineTokens?: number,
  limits?: Readonly<Record<string, number>>,
): Promise<AgentToolResult<unknown> | undefined> {
  const text = result.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  const limit = limits?.[toolName] ?? 8_192;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('CONTEXT_RESULT_LIMIT_INVALID');
  const receipt = effectReceiptText(result);
  const last = result.content.at(-1);
  const existingReceiptPart =
    receipt && last?.type === 'text' && last.text === receipt ? last : undefined;
  const native =
    result.details &&
    typeof result.details === 'object' &&
    ['miao.file-exec.result/1', 'miao.sandbox.result/1'].includes(
      String((result.details as { schema?: unknown }).schema),
    )
      ? (result.details as Record<string, unknown>)
      : undefined;
  // This is a display projection of an existing receipt, never a newly issued proof.
  const receiptPart =
    existingReceiptPart ??
    (native
      ? {
          type: 'text' as const,
          text: JSON.stringify({
            schema: native.schema,
            operationId: native.operationId,
            callId: native.callId,
            leaseId: native.leaseId,
            generation: native.generation,
            tool: native.tool,
            status: native.status,
            effect: native.effect,
            receipt: native.receipt,
          }),
        }
      : undefined);
  const bodyContent = existingReceiptPart ? result.content.slice(0, -1) : result.content;
  const bodyText = bodyContent
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  const fixedTokens = estimateMessageTokens({
    role: 'user',
    timestamp: 0,
    content: [
      ...bodyContent.filter((part) => part.type !== 'text'),
      ...(receiptPart ? [receiptPart] : []),
    ],
  });
  const textBudget =
    maxInlineTokens !== undefined
      ? Math.max(0, maxInlineTokens - fixedTokens)
      : Number.POSITIVE_INFINITY;
  if (text.length <= limit && estimateTextTokens(bodyText) <= textBudget) return undefined;
  // Never silently lose the full result when host storage is unavailable.
  if (!store?.recoveryAvailable) return undefined;
  let id: string;
  try {
    id = await store.save(text);
  } catch {
    console.warn('[miao-context] spill unavailable; keeping original tool result');
    return undefined;
  }
  const instruction = `complete result: result://temporary/${id}; use context_result_read with ${JSON.stringify({ id })} to continue`;
  // The outcome and proofs must remain visible even when a long body is spilled.
  const bodyLimit = Math.max(0, limit - (receiptPart ? receiptPart.text.length + 1 : 0));
  let shortened = truncateToolText(bodyText, bodyLimit, instruction);
  if (Number.isFinite(textBudget)) {
    let low = 0,
      high = Math.min(bodyLimit, bodyText.length);
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (estimateTextTokens(truncateToolText(bodyText, middle, instruction)) <= textBudget)
        low = middle;
      else high = middle - 1;
    }
    shortened = truncateToolText(bodyText, low, instruction);
    // The recovery notice itself must fit; do not silently remove the only recovery address.
    if (estimateTextTokens(shortened) > textBudget) return undefined;
  }
  if (shortened.length > bodyLimit) return undefined;
  let inserted = false;
  const content = bodyContent.flatMap<AgentToolResult<unknown>['content'][number]>((part) => {
    if (part.type !== 'text') return [part];
    if (inserted) return [];
    inserted = true;
    return [{ type: 'text' as const, text: shortened }];
  });
  if (!inserted) content.push({ type: 'text', text: shortened });
  if (receiptPart) content.push(receiptPart);
  return {
    ...result,
    content,
    details: {
      ...(result.details && typeof result.details === 'object'
        ? result.details
        : { originalDetails: result.details }),
      contextSpill: {
        id,
        totalChars: text.length,
        truncated: true,
        readTool: 'context_result_read',
        resource: 'result://temporary/' + id,
      },
    },
  };
}
/** Existing workflow detail renders this after the normal conversation refresh. */
export function spillDetail(details: unknown, previous?: string): string | undefined {
  const spill =
    details && typeof details === 'object'
      ? (details as { contextSpill?: { totalChars?: number } }).contextSpill
      : undefined;
  if (!spill || typeof spill.totalChars !== 'number') return previous;
  return [
    previous,
    `The result was truncated (${spill.totalChars} characters); the full content was saved and can be read.`,
  ]
    .filter(Boolean)
    .join('; ');
}
