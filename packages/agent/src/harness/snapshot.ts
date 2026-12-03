import { z } from 'zod';
import { createHash } from 'node:crypto';
import { SkillSnapshotSchema, type MiaoSkill } from '../foundation/skills/index';
import type { ContextSourcesSnapshot } from '../contracts/context';
import type { HarnessTask } from '../foundation/contracts/index';
import { contextHash } from '../context/fingerprint';
import {
  HarnessCatalogSchema,
  HarnessContentCatalog,
  type HarnessCatalogDocument,
} from './content';
import type { HarnessRuntimeAuthority } from './authority';
export const HarnessSkillSchema = SkillSnapshotSchema;
const contextSourceFile = z
  .object({
    sourceId: z.string().min(1),
    rootId: z.string().min(1),
    relativePath: z.string().min(1),
    matchedName: z.string().min(1).nullable(),
    assembly: z.enum(['instruction', 'replace-base', 'context']),
    order: z.number().finite(),
    status: z.enum(['included', 'skipped', 'truncated', 'error']),
    reason: z.string().nullable(),
    contentHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    bytes: z.number().int().nonnegative().nullable(),
    originalBytes: z.number().int().nonnegative().nullable(),
    estimatedTokens: z.number().int().nonnegative().nullable(),
    content: z.string().optional(),
  })
  .strict();
const contextSourceRoot = z
  .object({
    rootId: z.string().min(1),
    status: z.enum(['active', 'excluded']),
    reason: z.string().nullable(),
  })
  .strict();
const contextSourceState = z
  .object({
    sourceId: z.string().min(1),
    rootIds: z.array(z.string().min(1)),
    discovery: z.enum(['off', 'root', 'parents']),
    assembly: z.enum(['instruction', 'replace-base', 'context']),
    order: z.number().finite(),
    status: z.enum(['active', 'excluded']),
    reason: z.string().nullable(),
    roots: z.array(contextSourceRoot),
  })
  .strict();
const contextSources = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    sources: z.array(contextSourceState),
    files: z.array(contextSourceFile),
  })
  .strict();
const body = z
  .object({
    schemaVersion: z.literal(1),
    catalog: HarnessCatalogSchema,
    skills: z.array(HarnessSkillSchema),
    contextVersions: z.record(z.string(), z.number().int().positive()),
    contextSources: contextSources.optional(),
  })
  .strict();
const schema = body.extend({ revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type HarnessContentSnapshot = z.infer<typeof schema>;
export interface HarnessContentSource {
  catalog: HarnessCatalogDocument;
  skills: readonly MiaoSkill[];
  contextVersions: Record<string, number>;
  contextSources?: ContextSourcesSnapshot;
}
function validateContextSources(snapshot: ContextSourcesSnapshot | undefined): void {
  if (!snapshot) return;
  const sourceIds = new Set<string>();
  for (const source of snapshot.sources) {
    if (sourceIds.has(source.sourceId)) throw new Error('HARNESS_CONTEXT_SOURCE_DUPLICATE');
    sourceIds.add(source.sourceId);
  }
  const identities = new Set<string>();
  let replacements = 0;
  for (const file of snapshot.files) {
    const identity = `${file.sourceId}\0${file.rootId}\0${file.relativePath}`;
    if (identities.has(identity)) throw new Error('HARNESS_CONTEXT_FILE_DUPLICATE');
    identities.add(identity);
    if (file.status === 'included' || file.status === 'truncated') {
      if (
        file.content === undefined ||
        file.contentHash === null ||
        file.bytes === null ||
        file.originalBytes === null ||
        file.estimatedTokens === null
      )
        throw new Error('HARNESS_CONTEXT_FILE_INVALID');
      if (contextHash(file.content) !== file.contentHash)
        throw new Error('HARNESS_CONTEXT_FILE_HASH_MISMATCH');
      if (file.assembly === 'replace-base') replacements += 1;
    } else if (file.content !== undefined) {
      throw new Error('HARNESS_CONTEXT_FILE_INVALID');
    }
  }
  if (replacements > 1) throw new Error('CONTEXT_DISCOVERY_REPLACE_CONFLICT');
  if (snapshot.revision !== contextHash({ sources: snapshot.sources, files: snapshot.files }))
    throw new Error('HARNESS_CONTEXT_SOURCES_REVISION_MISMATCH');
}
export function createHarnessSnapshot(source: HarnessContentSource): HarnessContentSnapshot {
  const value = body.parse({ schemaVersion: 1, ...source });
  validateContextSources(value.contextSources);
  const catalog = new HarnessContentCatalog(value.catalog);
  if (
    new Set(value.skills.map((s) => s.id)).size !== value.skills.length ||
    new Set(value.skills.map((s) => s.name.trim().toLowerCase())).size !== value.skills.length
  )
    throw new Error('HARNESS_DUPLICATE_SKILL');
  for (const profile of catalog.list().profiles) {
    for (const id of profile.skills)
      if (!value.skills.some((s) => s.id === id)) throw new Error('HARNESS_SKILL_NOT_FOUND: ' + id);
    for (const id of profile.contexts)
      if (!value.contextVersions[id]) throw new Error('HARNESS_CONTEXT_NOT_FOUND: ' + id);
  }
  return { ...value, revision: contextHash(value) };
}
const validatedSnapshots = new Map<string, HarnessContentSnapshot>();
export function readHarnessSnapshot(input: unknown): HarnessContentSnapshot {
  // Key the complete supplied bytes, not its claimed revision. Changed/corrupt content
  // must pass validation again, and each caller gets an isolated copy of the result.
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(input) ?? 'undefined')
    .digest('hex');
  const cached = validatedSnapshots.get(fingerprint);
  if (cached) return structuredClone(cached);
  const parsed = schema.parse(input),
    { revision, ...value } = parsed;
  if (contextHash(value) !== revision) throw new Error('HARNESS_SNAPSHOT_CORRUPT');
  const snapshot = createHarnessSnapshot(value);
  if (validatedSnapshots.size >= 16)
    validatedSnapshots.delete(validatedSnapshots.keys().next().value!);
  validatedSnapshots.set(fingerprint, structuredClone(snapshot));
  return snapshot;
}
/** Task-owned immutable content, persisted before model execution. Current tools are never restored from here. */
export class HarnessSnapshots {
  constructor(
    private readonly coordinator: Pick<HarnessRuntimeAuthority, 'store' | 'checkpoint' | 'journal'>,
    private readonly source: (task?: HarnessTask) => HarnessContentSource,
  ) {}
  current(task?: HarnessTask): HarnessContentSnapshot {
    return createHarnessSnapshot(this.source(task));
  }
  read(task: HarnessTask): HarnessContentSnapshot | null {
    return task.checkpoint.harnessContent === undefined
      ? null
      : readHarnessSnapshot(task.checkpoint.harnessContent);
  }
  pin(task: HarnessTask, ancestors: ReadonlySet<string> = new Set()): HarnessContentSnapshot {
    if (ancestors.has(task.id)) throw new Error('HARNESS_PARENT_CYCLE');
    const visited = new Set([...ancestors, task.id]);
    return this.coordinator.store.transaction(() => {
      const current = this.coordinator.store.get('task', task.id);
      if (
        !current ||
        current.sessionId !== task.sessionId ||
        current.workspaceId !== task.workspaceId
      )
        throw new Error('HARNESS_TASK_BINDING_CHANGED');
      const existing = this.read(current);
      if (existing) return existing;
      const parent = current.parentTaskId
        ? this.coordinator.store.get('task', current.parentTaskId)
        : null;
      if (current.parentTaskId && (!parent || parent.workspaceId !== current.workspaceId))
        throw new Error('HARNESS_PARENT_UNAVAILABLE');
      const value = parent ? this.pin(parent, visited) : this.current(current);
      this.coordinator.checkpoint(current.id, { harnessContent: value });
      this.coordinator.journal(
        current,
        'harness.content_pinned',
        {
          revision: value.revision,
          catalogRevision: new HarnessContentCatalog(value.catalog).revision,
          inheritedFrom: parent?.id ?? null,
          migration: current.checkpoint.lastExecutionId ? 'legacy-task-first-pin' : null,
        },
        current.id,
      );
      return value;
    });
  }
}
