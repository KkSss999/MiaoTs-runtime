// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { AtomicStatus } from '../atomic-results';

export type OperationResultStatus =
  | AtomicStatus
  | 'committed'
  | 'conflict'
  | 'rejected'
  | 'exited'
  | 'cancelled'
  | 'timed_out';

export interface ToolPresentation {
  title: string;
  detail?: string;
}

const ATOMIC_STATUSES = new Set<AtomicStatus>([
  'returned',
  'failed',
  'partial',
  'unknown',
  'pending',
]);

/** Shared display projection for native tools. Plugins own their presentation. */
export function presentToolCall(toolName: string, rawArgs: unknown): ToolPresentation | null {
  const titles: Readonly<Record<string, string>> = {
    exec: 'Run command',
    file_read: 'Read file',
    file_write: 'Write file',
    file_edit: 'Edit file',
  };
  const title = titles[toolName];
  if (!title) return null;
  const args = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
  return { title, ...(typeof args.path === 'string' ? { detail: args.path.slice(0, 120) } : {}) };
}

/** Read an explicit receipt/result state; a successful IPC reply alone is not an outcome. */
export function operationResultStatus(
  raw: unknown,
  toolName?: string,
): OperationResultStatus | undefined {
  const checkedReceipt = findReceipt(raw);
  if (
    checkedReceipt?.valid === false &&
    typeof checkedReceipt.status === 'string' &&
    ATOMIC_STATUSES.has(checkedReceipt.status as AtomicStatus)
  )
    return checkedReceipt.status as AtomicStatus;
  const operationState = findOperationState(raw);
  if (operationState === 'committed') return 'committed';
  if (operationState === 'proposed') return 'pending';
  if (operationState === 'conflict') return 'conflict';
  if (operationState === 'rejected') return 'rejected';
  if (operationState === 'unknown') return 'unknown';
  if (operationState === 'unavailable') return 'rejected';

  const receipt = findReceipt(raw);
  const receiptStatus =
    receipt &&
    typeof receipt.status === 'string' &&
    ATOMIC_STATUSES.has(receipt.status as AtomicStatus)
      ? (receipt.status as AtomicStatus)
      : undefined;
  if (receiptStatus && receiptStatus !== 'returned') return receiptStatus;

  if (toolName === 'exec') {
    const execState = findExecState(raw);
    if (
      execState === 'exited' ||
      execState === 'cancelled' ||
      execState === 'timed_out' ||
      execState === 'unknown'
    )
      return execState;
  }
  if (receiptStatus) return receiptStatus;

  return undefined;
}

/** Existing Agent events encode non-returned atomic outcomes in a stable tool-result message. */
export function failedOperationStatus(error: {
  code?: unknown;
  message?: unknown;
  details?: unknown;
}): OperationResultStatus | undefined {
  const details =
    error.details && typeof error.details === 'object'
      ? (error.details as Record<string, unknown>)
      : null;
  const explicit = details?.resultStatus ?? details?.status;
  if (typeof explicit === 'string' && ATOMIC_STATUSES.has(explicit as AtomicStatus))
    return explicit as AtomicStatus;
  if (
    explicit === 'committed' ||
    explicit === 'proposed' ||
    explicit === 'conflict' ||
    explicit === 'rejected' ||
    explicit === 'unknown'
  )
    return explicit === 'proposed' ? 'pending' : explicit;
  const code = typeof error.code === 'string' ? error.code.toUpperCase() : '';
  const message = typeof error.message === 'string' ? error.message : '';
  const diagnostic = `${code} ${message}`.toUpperCase();
  if (/EFFECT_UNKNOWN|RESULT_UNKNOWN|OUTCOME_UNKNOWN/.test(diagnostic)) return 'unknown';
  if (/RESOURCE_CONFLICT|VERSION_CONFLICT|BASE_CONFLICT|CAS_CONFLICT/.test(diagnostic))
    return 'conflict';
  if (
    /OPERATION_ID_REUSED|RESOURCE_FORBIDDEN|RESOURCE_UNSUPPORTED|RESOURCE_INVALID|RESOURCE_NOT_FOUND|AUTHORITY_MISSING/.test(
      diagnostic,
    )
  )
    return 'rejected';
  if (message) {
    const match = /\bTool result:\s*(failed|unknown|partial)\b/i.exec(message);
    if (match) return match[1]!.toLowerCase() as AtomicStatus;
  }
  return undefined;
}

export function resultStatusLabel(status: OperationResultStatus | undefined): string | undefined {
  switch (status) {
    case 'committed':
      return '已提交';
    case 'conflict':
      return '版本冲突';
    case 'rejected':
      return '已拒绝';
    case 'exited':
      return '命令已退出';
    case 'cancelled':
      return '已取消';
    case 'timed_out':
      return '已超时';
    case 'pending':
      return '待决定';
    case 'partial':
      return '部分完成';
    case 'unknown':
      return '结果未知';
    case 'failed':
      return '未完成';
    default:
      return undefined;
  }
}

export function operationResultDetail(raw: unknown, toolName: string): string | undefined {
  if (toolName !== 'exec' || findExecState(raw) !== 'exited') return undefined;
  const exitCode = findExitCode(raw);
  return exitCode === undefined ? undefined : `退出代码 ${exitCode}`;
}

export function resultStatusMessage(status: OperationResultStatus | undefined): string | undefined {
  switch (status) {
    case 'pending':
      return '变更已提交决定流程，内容尚未生效。';
    case 'partial':
      return '部分操作已完成，请检查结果后再继续。';
    case 'unknown':
      return '结果尚未确认。请先只读核查，不要重复提交。';
    case 'conflict':
      return '资源版本已变化，原修改没有覆盖新版本。';
    case 'rejected':
      return '资源提供方拒绝了这次操作。';
    case 'failed':
      return '这次操作没有完成。';
    default:
      return undefined;
  }
}

function findReceipt(raw: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 3 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    record.atomicReceipt &&
    typeof record.atomicReceipt === 'object' &&
    !Array.isArray(record.atomicReceipt)
  )
    return record.atomicReceipt as Record<string, unknown>;
  for (const key of ['outcome', 'details', 'result', 'atomicData']) {
    const nested = findReceipt(record[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function findOperationState(raw: unknown, depth = 0): string | undefined {
  if (depth > 3 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.state === 'string' &&
    ['committed', 'proposed', 'conflict', 'rejected', 'unknown', 'unavailable'].includes(
      record.state,
    )
  )
    return record.state;
  for (const key of ['outcome', 'details', 'result', 'atomicData']) {
    const nested = findOperationState(record[key], depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

function findExecState(raw: unknown, depth = 0): string | undefined {
  if (depth > 3 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.state === 'string' &&
    ['exited', 'cancelled', 'timed_out', 'unknown'].includes(record.state)
  )
    return record.state;
  for (const key of ['outcome', 'details', 'result', 'atomicData']) {
    const nested = findExecState(record[key], depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

function findExitCode(raw: unknown, depth = 0): number | undefined {
  if (depth > 3 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.exitCode === 'number' && Number.isInteger(record.exitCode))
    return record.exitCode;
  for (const key of ['outcome', 'details', 'result', 'atomicData']) {
    const nested = findExitCode(record[key], depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}
