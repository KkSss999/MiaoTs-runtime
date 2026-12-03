import {
  assertSkillReadMatches,
  mergeSkillCatalogue,
  skillSnapshotDigest,
  type MiaoSkill,
} from '../foundation/skills/index';
import type { MiaoAgentSession, HarnessTask } from '../foundation/contracts/index';
import type { HarnessStore } from '../harness/store';
import type { SkillProvider, SkillProviderContext } from '../foundation/skills/provider';

/**
 * Which Skills a Session is offered, and the one moment a Skill is frozen onto its Task.
 *
 * Discovery reads the configured Skill providers. Registered base Skills are the
 * catalogue those discoveries are merged against. Adoption is
 * the opposite kind of operation: an asynchronous file read followed by an atomic commit onto a
 * Task checkpoint, with every race the read can lose checked explicitly — the Task may have ended,
 * the Session may have moved on, the role may no longer offer the Skill, or a concurrent adoption
 * may have won. That state machine has its own map of in-flight adoptions, which is why it lives
 * here rather than inside `AgentRuntime`.
 */

export interface SkillCataloguePort {
  scopeRoot(): string | undefined;
  /** Ordered providers are resolved here; SkillRegistry remains the sole static registry. */
  skillProviders(): readonly SkillProvider[];
  /** Skills registered with the runtime itself, before workspace discovery. */
  baseSkills(): readonly MiaoSkill[];
  currentTask(sessionId: string): HarnessTask | null | undefined;
  store(): HarnessStore;
  checkpoint(
    taskId: string,
    patch: { adoptedSkills: Record<string, { skill: MiaoSkill; digest: string }> },
  ): void;
  journal(record: HarnessTask, type: string, data: Record<string, unknown>, taskId: string): void;
  /** Whether the Session's current plan still offers this Skill (role and tool visibility). */
  offersSkill(sessionId: string, skillId: string): boolean;
  disposed(): boolean;
}

export class SkillCatalogue {
  private readonly adopting = new Map<string, Promise<MiaoSkill>>();

  constructor(private readonly port: SkillCataloguePort) {}

  /**
   * Read current sources for one independent, not-yet-pinned Task. There is no
   * cross-Task discovery cache to invalidate: starting a new independent Task
   * is the refresh boundary. Continuations and children use their Task pins.
   */
  async discover(binding: {
    workspaceId: string;
  }): Promise<{ skills: MiaoSkill[]; issues: unknown[] }> {
    const context: SkillProviderContext = {
      workspaceId: binding.workspaceId,
      scopeRoot: this.port.scopeRoot(),
    };
    const providers = this.port.skillProviders();
    if (providers.length > 0) {
      const names = new Set<string>();
      const baseSkills = this.port.baseSkills();
      const skills: MiaoSkill[] = [];
      const issues: Array<{ source: string; issue: string }> = [];
      for (const provider of providers) {
        if (!provider.id.trim() || names.has(provider.id))
          throw new Error('SKILL_PROVIDER_ID_CONFLICT');
        names.add(provider.id);
        const discovered = await provider.discover(context);
        const candidates = discovered.skills.map((skill) => {
          if (!skill.locator?.trim()) throw new Error('SKILL_PROVIDER_LOCATOR_REQUIRED');
          return { ...skill, providerId: provider.id, content: '' };
        });
        const merged = mergeSkillCatalogue([...baseSkills, ...skills], {
          skills: candidates,
          issues: discovered.issues,
        });
        skills.push(...merged.skills);
        issues.push(...merged.issues);
      }
      return { skills, issues };
    }

    return { skills: [], issues: [] };
  }

  async adopt(session: MiaoAgentSession, offered: MiaoSkill): Promise<MiaoSkill> {
    const task = this.port.currentTask(session.id);
    if (!task || !task.checkpoint.harnessContent) throw new Error('SKILL_TASK_NOT_PREPARED');
    const key = task.id + ':' + offered.id;
    const pending = this.adopting.get(key);
    const adopt = async () => {
      const existing = (task.checkpoint.adoptedSkills ?? {}) as Record<
        string,
        { skill: MiaoSkill; digest: string }
      >;
      const pinned = Object.hasOwn(existing, offered.id) ? existing[offered.id] : undefined;
      if (pinned) {
        if (skillSnapshotDigest(pinned.skill) !== pinned.digest)
          throw new Error('SKILL_SNAPSHOT_CORRUPT');
        return pinned.skill;
      }
      const provider =
        offered.providerId === undefined
          ? undefined
          : this.port.skillProviders().find((candidate) => candidate.id === offered.providerId);
      if (offered.providerId !== undefined && !provider)
        throw new Error('SKILL_PROVIDER_UNAVAILABLE');
      let loaded: MiaoSkill | undefined;
      if (provider) {
        loaded = await provider.load({
          workspaceId: task.workspaceId,
          scopeRoot: this.port.scopeRoot(),
          skill: offered,
        });
      } else if (offered.content) {
        loaded = offered;
      }
      const skill =
        loaded && provider
          ? { ...loaded, providerId: offered.providerId, locator: offered.locator }
          : loaded;
      if (!skill || !skill.content.trim()) throw new Error('SKILL_BODY_UNAVAILABLE');
      assertSkillReadMatches(offered, skill);
      return this.port.store().transaction(() => {
        const current = this.port.store().get('task', task.id);
        if (
          this.port.disposed() ||
          !current ||
          this.port.currentTask(session.id)?.id !== task.id ||
          ['cancelled', 'succeeded', 'failed'].includes(current.status)
        )
          throw new Error('SKILL_ADOPTION_CANCELLED');
        // Re-evaluate live role/tool visibility after asynchronous file access.
        if (!this.port.offersSkill(session.id, skill.id)) throw new Error('SKILL_NOT_AVAILABLE');
        const adopted = (current.checkpoint.adoptedSkills ?? {}) as typeof existing;
        const raced = Object.hasOwn(adopted, skill.id) ? adopted[skill.id] : undefined;
        if (raced) {
          if (skillSnapshotDigest(raced.skill) !== raced.digest)
            throw new Error('SKILL_SNAPSHOT_CORRUPT');
          return raced.skill;
        }
        const digest = skillSnapshotDigest(skill);
        if (
          Buffer.byteLength(JSON.stringify({ ...adopted, [skill.id]: { skill, digest } }), 'utf8') >
          524288
        )
          throw new Error('SKILL_ADOPTION_BUDGET_EXCEEDED');
        this.port.checkpoint(task.id, {
          adoptedSkills: { ...adopted, [skill.id]: { skill, digest } },
        });
        this.port.journal(
          current,
          'skill.adopted',
          {
            id: skill.id,
            source: skill.source,
            version: skill.version ?? 1,
            contentDigest: digest,
          },
          task.id,
        );
        return skill;
      });
    };
    const work = pending ?? adopt();
    if (!pending) this.adopting.set(key, work);
    try {
      const skill = await work;
      const provider =
        skill.providerId === undefined
          ? undefined
          : this.port.skillProviders().find((candidate) => candidate.id === skill.providerId);
      if (skill.providerId !== undefined && !provider)
        throw new Error('SKILL_PROVIDER_UNAVAILABLE');
      await provider?.authorizeRead?.({
        workspaceId: task.workspaceId,
        scopeRoot: this.port.scopeRoot(),
        skill,
      });
      const current = this.port.currentTask(session.id);
      if (
        this.port.disposed() ||
        current?.id !== task.id ||
        ['cancelled', 'succeeded', 'failed'].includes(current.status) ||
        !this.port.offersSkill(session.id, skill.id)
      )
        throw new Error('SKILL_NOT_AVAILABLE');
      return skill;
    } finally {
      if (this.adopting.get(key) === work) this.adopting.delete(key);
    }
  }
}
