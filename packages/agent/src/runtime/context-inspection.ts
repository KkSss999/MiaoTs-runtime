import type * as API from '../contracts/agent-service';
import type { ContextManifestEntry, ContextSourcesSnapshot } from '../contracts/context';
import type { ModelIdentity } from '../contracts/model';
import {
  readContextServiceSnapshot,
  type ContextServiceSnapshot,
} from '../context/context-service';
import { contextHash } from '../context/fingerprint';
import { readProjection, type ContextProjection } from '../context/projection';
import type { AgentMessage } from '../core';
import type { HarnessTask, MiaoAgentSession, MiaoContextState } from '../foundation/contracts';
import type { AgentContextInspectionView } from './agent-manager';

export interface BuildContextInspectionInput {
  session: MiaoAgentSession;
  task: HarnessTask | null;
  executionId: string | null;
  pinned: ContextSourcesSnapshot | null;
  view: AgentContextInspectionView;
  includeText: boolean;
  preview?: ContextSourcesSnapshot;
  note?: string | null;
}

function modelIdentity(session: MiaoAgentSession): ModelIdentity {
  return { providerId: session.model.providerId, modelId: session.model.modelId };
}

function projectionOf(value: unknown): ContextProjection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as ContextProjection;
  return candidate.version === 1 && Number.isInteger(candidate.startIndex) ? candidate : undefined;
}

function redact(snapshot: ContextSourcesSnapshot, includeText: boolean): ContextSourcesSnapshot {
  return {
    ...snapshot,
    files: snapshot.files.map((file) => {
      if (includeText) return { ...file };
      const { content: _content, ...metadata } = file;
      return metadata;
    }),
  };
}

function previewAssembly(snapshot: ContextSourcesSnapshot): {
  manifest: ContextManifestEntry[];
  sources: API.AgentContextSourceSnapshot[];
} {
  const manifest: ContextManifestEntry[] = [];
  const sources: API.AgentContextSourceSnapshot[] = [];
  for (const state of snapshot.sources) {
    if (state.status !== 'active') continue;
    const providerId = `context-file:${state.sourceId}`;
    const source = { id: providerId, version: 1 as const, trust: 'host' as const };
    const files = snapshot.files.filter(
      (file) =>
        file.sourceId === state.sourceId &&
        file.assembly !== 'replace-base' &&
        (file.status === 'included' || file.status === 'truncated') &&
        file.contentHash !== null,
    );
    if (files.length === 0) continue;
    const contributionIds = files.map(
      (file) => `${providerId}:${file.rootId}:${file.relativePath}`,
    );
    sources.push({
      providerId,
      source,
      revision: contextHash({ source, contributionIds }),
      contributionIds,
    });
    for (const file of files)
      manifest.push({
        providerId,
        source,
        id: `${providerId}:${file.rootId}:${file.relativePath}`,
        kind: file.assembly === 'context' ? 'messages' : 'instruction',
        contentHash: file.contentHash!,
      });
  }
  return { manifest, sources };
}

function totals(snapshot: ContextSourcesSnapshot | null): API.AgentContextTotalsSnapshot {
  const files = snapshot?.files ?? [];
  return {
    files: files.length,
    included: files.filter((file) => file.status === 'included' || file.status === 'truncated')
      .length,
    skipped: files.filter((file) => file.status === 'skipped' || file.status === 'error').length,
    truncated: files.filter((file) => file.status === 'truncated').length,
    bytes: files.reduce((sum, file) => sum + (file.bytes ?? 0), 0),
    estimatedTokens: files.reduce((sum, file) => sum + (file.estimatedTokens ?? 0), 0),
  };
}

function baseInstruction(
  snapshot: ContextSourcesSnapshot | null,
): API.AgentContextInspectionSnapshot['baseInstruction'] {
  const replacement = snapshot?.files.find(
    (file) =>
      file.assembly === 'replace-base' &&
      (file.status === 'included' || file.status === 'truncated') &&
      file.contentHash !== null,
  );
  return replacement
    ? {
        sourceId: replacement.sourceId,
        rootId: replacement.rootId,
        relativePath: replacement.relativePath,
        contentHash: replacement.contentHash!,
      }
    : null;
}

function projectionSummary(
  snapshot: ContextServiceSnapshot | undefined,
  view: AgentContextInspectionView,
): API.AgentContextProjectionSnapshot | null {
  const messages: AgentMessage[] = view.live?.messages ?? view.persisted?.messages ?? [];
  let projection: ContextProjection | undefined;
  let state: MiaoContextState | undefined = view.live?.state.context ?? view.persisted?.context;

  const candidates: unknown[] = [];
  if (snapshot?.projection) candidates.push(snapshot.projection);
  const liveProjection = view.live?.projection;
  if (liveProjection)
    candidates.push('projection' in liveProjection ? liveProjection.projection : liveProjection);
  const persistedProjection = view.persisted?.projection;
  if (persistedProjection)
    candidates.push(
      'projection' in persistedProjection ? persistedProjection.projection : persistedProjection,
    );
  for (const candidate of candidates) {
    const value = projectionOf(candidate);
    if (!value) continue;
    const valid = readProjection(value, messages, value.startIndex);
    if (valid) {
      projection = valid;
      break;
    }
  }
  state ??= projection?.state;
  if (!projection && !state) return null;
  return {
    compacted: state?.summarized ?? Boolean(projection?.summary),
    boundaryMessageIndex:
      projection?.startIndex ?? state?.lastCompaction?.boundaryMessageIndex ?? 0,
    summarizedMessages: state?.summarizedMessages ?? 0,
    tokensBefore: state?.tokensBefore ?? 0,
    tokensAfter: state?.tokensAfter ?? 0,
    lastCompaction: state?.lastCompaction ?? null,
  };
}

function exactPreparation(
  view: AgentContextInspectionView,
  sessionId: string,
  taskId: string | null,
  executionId: string | null,
):
  | {
      kind: 'prepared' | 'persisted';
      snapshot: ContextServiceSnapshot;
      preparedTaskId: string | null;
      preparedExecutionId: string | null;
    }
  | undefined {
  if (!taskId) return undefined;
  const live = view.live?.prepared;
  if (
    live &&
    live.binding.sessionId === sessionId &&
    live.binding.taskId === taskId &&
    (executionId === null || live.binding.executionId === executionId)
  )
    return {
      kind: 'prepared',
      snapshot: live.snapshot,
      preparedTaskId: live.binding.taskId ?? null,
      preparedExecutionId: live.binding.executionId ?? null,
    };

  const persisted = readContextServiceSnapshot(view.persisted?.projection);
  if (
    persisted &&
    persisted.taskId === taskId &&
    (executionId === null || persisted.executionId === executionId)
  )
    return {
      kind: 'persisted',
      snapshot: persisted,
      preparedTaskId: persisted.taskId ?? null,
      preparedExecutionId: persisted.executionId ?? null,
    };
  return undefined;
}

/** Assemble the read-only service snapshot from already-owned state. No filesystem or store access. */
export function buildContextInspection(
  input: BuildContextInspectionInput,
): API.AgentContextInspectionSnapshot {
  const { session, task, executionId, pinned, view, includeText, preview } = input;
  const taskId = task?.id ?? null;
  const model = modelIdentity(session);
  const exact = preview ? undefined : exactPreparation(view, session.id, taskId, executionId);
  const snapshot = exact?.snapshot;

  if (preview) {
    const assembly = previewAssembly(preview);
    return {
      workspaceId: session.workspaceId,
      agentId: session.agentId,
      sessionId: session.id,
      taskId,
      executionId,
      state: 'preview',
      preparedAt: null,
      preparedTaskId: null,
      preparedExecutionId: null,
      note: input.note ?? 'PREVIEW_DOES_NOT_CHANGE_TASK',
      model,
      policy: null,
      budget: null,
      hashes: {
        model: null,
        sources: contextHash(assembly),
        system: null,
        tools: null,
        transcript: null,
        context: null,
        contextSources: preview.revision,
      },
      manifest: assembly.manifest,
      sources: assembly.sources,
      contextSources: redact(preview, includeText),
      totals: totals(preview),
      baseInstruction: baseInstruction(preview),
      projection: null,
    };
  }

  const persistedSnapshot = readContextServiceSnapshot(view.persisted?.projection);
  const bindingUnverified = Boolean(
    task && view.persisted && (!persistedSnapshot || persistedSnapshot.taskId !== task.id),
  );
  const note =
    input.note ??
    (exact
      ? null
      : bindingUnverified
        ? 'PERSISTED_PREPARATION_BINDING_UNVERIFIED'
        : executionId !== null && task
          ? 'EXECUTION_PREPARED_STATE_NOT_RETAINED'
          : null);

  return {
    workspaceId: session.workspaceId,
    agentId: session.agentId,
    sessionId: session.id,
    taskId,
    executionId,
    state: exact?.kind ?? (task ? 'pinned' : 'none'),
    preparedAt: snapshot?.preparedAt ?? null,
    preparedTaskId: exact?.preparedTaskId ?? snapshot?.taskId ?? null,
    preparedExecutionId: exact?.preparedExecutionId ?? snapshot?.executionId ?? null,
    note,
    model: snapshot?.model ?? model,
    policy: snapshot?.policy ?? null,
    budget: snapshot
      ? {
          contextWindow: snapshot.budget.contextWindow,
          outputTokens: snapshot.budget.outputTokens,
          availableInputTokens: snapshot.budget.availableInputTokens,
          pressureTokens: snapshot.budget.pressureTokens,
          admitted: snapshot.budget.admitted,
          estimatedTokens: snapshot.budget.estimatedTokens,
          basis: snapshot.budget.basis,
          ...(snapshot.compactionTriggerTokens !== undefined
            ? { compactionTriggerTokens: snapshot.compactionTriggerTokens }
            : {}),
        }
      : null,
    hashes: {
      model: snapshot?.modelHash ?? null,
      sources: snapshot?.sourceHash ?? null,
      system: snapshot?.systemHash ?? null,
      tools: snapshot?.toolSchemaHash ?? null,
      transcript: snapshot?.transcriptHash ?? null,
      context: snapshot?.contextHash ?? null,
      contextSources: pinned?.revision ?? null,
    },
    manifest: snapshot ? structuredClone(snapshot.manifest) : [],
    sources: snapshot ? structuredClone(snapshot.sources) : [],
    contextSources: pinned ? redact(pinned, includeText) : null,
    totals: totals(pinned),
    baseInstruction: baseInstruction(pinned),
    projection: projectionSummary(snapshot, view),
  };
}
