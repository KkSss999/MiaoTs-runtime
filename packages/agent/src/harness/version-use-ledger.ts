import { createHash } from 'node:crypto';
import {
  VersionUseSchema,
  VersionUseOwnerSchema,
  type VersionUse,
  type VersionUseOwner,
  type VersionUseKey,
  type VersionUseLedger,
  type HarnessBinding,
} from '../foundation/contracts/index';
import { allHarnessRecords, type HarnessStore } from './store';

/** References are owned by the execution/task that read them, never copied into Event. */
export class HarnessVersionUseLedger implements VersionUseLedger {
  constructor(
    private readonly store: HarnessStore,
    private readonly context: HarnessBinding & {
      taskId: string;
      executionId: string | null;
      runId: string | null;
    },
    private readonly now = Date.now,
  ) {}
  private validate(owner: VersionUseOwner): void {
    VersionUseOwnerSchema.parse(owner);
    const task = this.store.get('task', this.context.taskId);
    if (
      !task ||
      task.workspaceId !== this.context.workspaceId ||
      task.sessionId !== this.context.sessionId
    )
      throw new Error('VERSION_USE_TASK_MISMATCH');
    if (owner.kind === 'task' ? owner.id !== this.context.taskId : owner.id !== this.context.runId)
      throw new Error('VERSION_USE_OWNER_MISMATCH');
  }
  record(owner: VersionUseOwner, uses: VersionUse[]): void {
    this.validate(owner);
    this.store.transaction(() => {
      for (const raw of uses) {
        const use = VersionUseSchema.parse(raw);
        const id = `version-use:${createHash('sha256')
          .update(
            JSON.stringify([
              this.context.workspaceId,
              owner.kind,
              owner.id,
              use.domain,
              use.targetId,
              use.version.versionId,
            ]),
          )
          .digest('hex')}`;
        const prior = this.store.get('journal', id);
        if (prior) {
          if (JSON.stringify(prior.data.use) !== JSON.stringify(use))
            throw new Error('VERSION_USE_IMMUTABLE');
          continue;
        }
        const at = this.now();
        this.store.put(
          {
            kind: 'journal',
            id,
            revision: 0,
            createdAt: at,
            updatedAt: at,
            workspaceId: this.context.workspaceId,
            sessionId: this.context.sessionId,
            agentId: this.context.agentId,
            storeId: this.context.storeId,
            taskId: this.context.taskId,
            executionId: this.context.executionId,
            type: 'version-use',
            data: { owner, use },
          },
          null,
        );
      }
    });
  }
  usersOf(key: VersionUseKey): VersionUseOwner[] {
    return versionUsers(this.store, this.context.workspaceId, key);
  }

  usedBy(owner: VersionUseOwner): VersionUse[] {
    this.validate(owner);
    return allHarnessRecords(this.store, 'journal', {
      workspaceId: this.context.workspaceId,
      taskId: this.context.taskId,
    })
      .filter((entry) => {
        const saved = entry.data.owner as VersionUseOwner | undefined;
        return entry.type === 'version-use' && saved?.kind === owner.kind && saved.id === owner.id;
      })
      .map((entry) => VersionUseSchema.parse(entry.data.use));
  }
}

export function versionUsers(
  store: HarnessStore,
  workspaceId: string,
  key: VersionUseKey,
): VersionUseOwner[] {
  const owners = new Map<string, VersionUseOwner>();
  for (const entry of allHarnessRecords(store, 'journal', {
    workspaceId: workspaceId,
    versionUseKey: key,
  })) {
    if (entry.type !== 'version-use') continue;
    const use = VersionUseSchema.parse(entry.data.use);
    if (
      use.domain !== key.domain ||
      use.targetId !== key.targetId ||
      use.version.versionId !== key.version.versionId ||
      use.version.contentHash !== key.version.contentHash
    )
      continue;
    const owner = VersionUseOwnerSchema.parse(entry.data.owner);
    owners.set(JSON.stringify([owner.kind, owner.id]), owner);
  }
  return [...owners.values()];
}
