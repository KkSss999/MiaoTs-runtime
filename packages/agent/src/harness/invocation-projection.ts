import type {
  AgentInvocationReceiptSnapshot,
  AgentInvocationSnapshot,
} from '../contracts/agent-service';
import type { PluginToolInvocationMetadata, ResultEffect } from '../contracts/capabilities';
import type { HarnessExecution, HarnessRecord, HarnessTask } from '../foundation/contracts/index';
import { allHarnessRecords, type HarnessStore } from './store';

type Journal = Extract<HarnessRecord, { kind: 'journal' }>;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const effects = new Set([
  'observed',
  'committed',
  'selected',
  'queued',
  'not_applied',
  'partial',
  'unknown',
]);
const statuses = new Set(['returned', 'failed', 'partial', 'unknown', 'pending']);

export function pluginInvocationMetadata(value: unknown): PluginToolInvocationMetadata | undefined {
  if (
    !object(value) ||
    !text(value.pluginId) ||
    !text(value.pluginVersion) ||
    !(
      value.implementationHash === null ||
      (typeof value.implementationHash === 'string' &&
        /^[a-f0-9]{64}$/.test(value.implementationHash))
    ) ||
    typeof value.manifestHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.manifestHash) ||
    !text(value.actionRef) ||
    !text(value.toolSchemaVersion) ||
    !text(value.resultSchemaId) ||
    !Number.isSafeInteger(value.resultVersion) ||
    Number(value.resultVersion) < 1 ||
    !['read', 'write', 'unknown'].includes(String(value.effectClass))
  )
    return undefined;
  return value as unknown as PluginToolInvocationMetadata;
}

function effectReceipt(
  row: Journal | undefined,
  invocationId: string,
  toolName: string,
  schemaId: string | null,
  resultVersion: number | null,
): AgentInvocationReceiptSnapshot | null {
  if (!row || row.data.receiptVerified !== true || !object(row.data.resultReceipt)) return null;
  const receipt = row.data.resultReceipt;
  if (
    !schemaId ||
    !resultVersion ||
    receipt.id !== invocationId ||
    receipt.tool !== toolName ||
    receipt.schemaId !== schemaId ||
    receipt.resultVersion !== resultVersion ||
    receipt.valid !== true ||
    !statuses.has(String(receipt.status)) ||
    !effects.has(String(receipt.effect)) ||
    typeof receipt.dataDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(receipt.dataDigest) ||
    (receipt.effect === 'not_applied' && receipt.status !== 'failed') ||
    (receipt.effect === 'not_applied'
      ? row.data.receiptDispatch !== 'not_dispatched'
      : row.data.receiptDispatch !== 'dispatched')
  )
    return null;
  return {
    kind: 'effect',
    id: invocationId,
    invocationId,
    toolName,
    schemaId,
    resultVersion,
    status: receipt.status as AgentInvocationReceiptSnapshot['status'],
    effect: receipt.effect as ResultEffect,
    valid: true,
    dispatch: row.data.receiptDispatch as 'not_dispatched' | 'dispatched',
    dataDigest: receipt.dataDigest,
  };
}

function preDispatchReceipt(
  row: Journal | undefined,
  invocationId: string,
  toolName: string,
  schemaId: string | null,
  resultVersion: number | null,
): AgentInvocationReceiptSnapshot | null {
  if (!row || !object(row.data.preDispatchReceipt)) return null;
  const receipt = row.data.preDispatchReceipt;
  if (
    receipt.authority !== 'miao.agent.pre-dispatch/1' ||
    receipt.id !== invocationId ||
    receipt.invocationId !== invocationId ||
    receipt.toolName !== toolName ||
    receipt.schemaId !== schemaId ||
    receipt.resultVersion !== resultVersion ||
    receipt.status !== 'failed' ||
    receipt.effect !== 'not_applied' ||
    receipt.valid !== true ||
    receipt.dispatch !== 'not_dispatched' ||
    !text(receipt.reasonCode)
  )
    return null;
  return {
    kind: 'pre_dispatch',
    id: invocationId,
    invocationId,
    toolName,
    schemaId: schemaId!,
    resultVersion: resultVersion!,
    status: 'failed',
    effect: 'not_applied',
    valid: true,
    dispatch: 'not_dispatched',
    authority: 'miao.agent.pre-dispatch/1',
    reasonCode: receipt.reasonCode,
  };
}

/** Derived exclusively from the existing durable Harness journal; it never dispatches or reconciles effects. */
export function projectExecutionInvocations(
  store: HarnessStore,
  task: HarnessTask,
  execution: HarnessExecution,
): AgentInvocationSnapshot[] {
  const rows = allHarnessRecords(store, 'journal', {
    taskId: task.id,
    journalTypes: [
      'tool.started',
      'tool.rejected',
      'tool.completed',
      'tool.failed',
      'tool.unknown',
      'tool.pending',
      'tool.partial',
    ],
  }).filter(
    (row) =>
      row.executionId === execution.id &&
      row.workspaceId === task.workspaceId &&
      row.sessionId === task.sessionId &&
      row.agentId === task.agentId,
  );
  const groups = new Map<string, Journal[]>();
  for (const row of rows) {
    if (!text(row.data.invocationId)) continue;
    const group = groups.get(row.data.invocationId) ?? [];
    group.push(row);
    groups.set(row.data.invocationId, group);
  }
  const snapshots: AgentInvocationSnapshot[] = [];
  for (const [invocationId, group] of groups) {
    const start = group.find((row) => row.type === 'tool.started');
    const rejected = group.find((row) => row.type === 'tool.rejected');
    const identity = start ?? rejected;
    if (!identity || !text(identity.data.toolName)) continue;
    const toolName = identity.data.toolName;
    const plugin = pluginInvocationMetadata(identity.data.plugin);
    const contract = object(identity.data.contract) ? identity.data.contract : undefined;
    const resultSchemaId =
      plugin?.resultSchemaId ??
      (text(contract?.resultSchemaId)
        ? contract.resultSchemaId
        : rejected &&
            object(rejected.data.preDispatchReceipt) &&
            text(rejected.data.preDispatchReceipt.schemaId)
          ? rejected.data.preDispatchReceipt.schemaId
          : null);
    const resultVersion =
      plugin?.resultVersion ??
      (Number.isSafeInteger(contract?.resultVersion) && Number(contract?.resultVersion) > 0
        ? Number(contract?.resultVersion)
        : rejected &&
            object(rejected.data.preDispatchReceipt) &&
            Number.isSafeInteger(rejected.data.preDispatchReceipt.resultVersion)
          ? Number(rejected.data.preDispatchReceipt.resultVersion)
          : null);
    const effectClass =
      identity.data.effect === 'read' || identity.data.effect === 'write'
        ? identity.data.effect
        : 'unknown';
    const terminal = [...group]
      .reverse()
      .find((row) =>
        ['tool.completed', 'tool.failed', 'tool.unknown', 'tool.pending', 'tool.partial'].includes(
          row.type,
        ),
      );
    const unknown = group.some((row) => row.type === 'tool.unknown');
    const lateResponse = group.some((row) => row.data.late === true);
    const rejection = preDispatchReceipt(
      rejected,
      invocationId,
      toolName,
      resultSchemaId,
      resultVersion,
    );
    const verified = effectReceipt(terminal, invocationId, toolName, resultSchemaId, resultVersion);
    const resultStatus =
      terminal && statuses.has(String(terminal.data.resultStatus))
        ? (terminal.data.resultStatus as AgentInvocationSnapshot['resultStatus'])
        : rejection
          ? 'failed'
          : null;
    let state: AgentInvocationSnapshot['state'] =
      execution.status === 'running' || execution.status === 'waiting_owner'
        ? 'pending'
        : 'unknown';
    let effect: ResultEffect = 'unknown';
    if (unknown || lateResponse) state = 'unknown';
    else if (rejection) {
      state = 'not_applied';
      effect = 'not_applied';
    } else if (terminal && verified) {
      effect = verified.effect;
      if (effect === 'not_applied') state = 'not_applied';
      else if (verified.status === 'unknown' || verified.status === 'partial') {
        state = 'unknown';
        effect = verified.status === 'partial' ? 'partial' : 'unknown';
      } else if (effect === 'unknown' || effect === 'partial') state = 'unknown';
      else if (effect === 'queued' || verified.status === 'pending') state = 'pending';
      else state = verified.status === 'failed' ? 'failed' : 'returned';
    } else if (terminal?.type === 'tool.completed' && effectClass === 'read') {
      state = 'returned';
      effect = 'observed';
    } else if (terminal) state = 'unknown';
    const generation = identity.data.processGeneration;
    snapshots.push({
      workspaceId: task.workspaceId,
      agentId: task.agentId,
      sessionId: task.sessionId,
      taskId: task.id,
      executionId: execution.id,
      invocationId,
      processGeneration:
        (typeof generation === 'string' && generation.length) ||
        (typeof generation === 'number' && Number.isFinite(generation))
          ? (generation as string | number)
          : null,
      toolName,
      effectClass,
      pluginId: plugin?.pluginId ?? null,
      pluginVersion: plugin?.pluginVersion ?? null,
      implementationHash: plugin?.implementationHash ?? null,
      manifestHash: plugin?.manifestHash ?? null,
      actionRef: plugin?.actionRef ?? null,
      toolSchemaVersion: plugin?.toolSchemaVersion ?? null,
      inputSchemaFingerprint:
        typeof identity.data.inputSchemaFingerprint === 'string' &&
        /^[a-f0-9]{64}$/.test(identity.data.inputSchemaFingerprint)
          ? identity.data.inputSchemaFingerprint
          : null,
      resultSchemaId,
      resultVersion,
      state,
      effect,
      resultStatus,
      receipt: rejection ?? verified,
      lateResponse,
      startedAt: identity.createdAt,
      settledAt: terminal?.createdAt ?? rejected?.createdAt ?? null,
    });
  }
  return snapshots.sort(
    (a, b) => a.startedAt - b.startedAt || a.invocationId.localeCompare(b.invocationId),
  );
}
