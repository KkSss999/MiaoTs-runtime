import type { MiaoSkill } from './skill';

/** Provider-neutral lookup context supplied by the embedding Host. */
export interface SkillProviderContext {
  readonly workspaceId: string;
  readonly scopeRoot?: string;
  /** Cooperative cancellation; providers must not publish results after cancellation. */
  readonly signal?: AbortSignal;
}

/** Skill metadata shown to the model before its full instructions are loaded. */
export type SkillSummary = Omit<MiaoSkill, 'content'>;

export interface SkillProviderIssue {
  readonly source: string;
  readonly issue: string;
}

export interface SkillProviderDiscovery {
  readonly skills: readonly SkillSummary[];
  readonly issues: readonly SkillProviderIssue[];
}

/**
 * An optional source of skills. `locator` is opaque to MiaoTs; only the owning
 * provider may resolve it. Discovery returns summaries and loading returns the
 * full version that the Runtime may pin onto its existing Task snapshot.
 * Observe `signal` before work and after asynchronous stages; cancellation rejects
 * rather than becoming a discovery issue. This is cooperative and does not imply
 * interruption of arbitrary Host callbacks or an OS filesystem transaction.
 */
export interface SkillProvider {
  readonly id: string;
  discover(context: SkillProviderContext): Promise<SkillProviderDiscovery>;
  load(
    input: SkillProviderContext & { readonly skill: SkillSummary },
  ): Promise<MiaoSkill | undefined>;
  /** Recheck Host permission before returning an adopted snapshot, without reloading its body. */
  authorizeRead?(input: SkillProviderContext & { readonly skill: SkillSummary }): Promise<void>;
}
