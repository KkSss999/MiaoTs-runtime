import type { AgentTool } from '../core';
import type { MiaoAgentSession } from '../foundation/contracts/index';
import type { MiaoSkill } from '../foundation/skills/index';
import {
  configurationError,
  ConfigurationProblemSchema,
  HarnessConfigurationError,
} from '../harness/configuration-error';
import { HarnessContentCatalog, type HarnessCatalogDocument } from '../harness/content';
import { OFFICIAL_HARNESS_CONTENT } from '../harness/profiles';
import { HarnessSnapshots, createHarnessSnapshot } from '../harness/snapshot';
import { HarnessContextRegistry } from '../harness/contexts';
import {
  composeHarnessPrompt,
  resolveHarness,
  type HarnessIdentity,
  type HarnessPlan,
  type HarnessAssemblyContribution,
} from '../harness';
import type { HarnessRuntimeAuthority } from '../harness/authority';
import { allHarnessRecords } from '../harness/store';
import type { ContextSourcesSnapshot } from '../contracts/context';
import { CONTEXT_FILE_PROVIDER_ORDER_BASE } from '../context/discovery';
import { contextHash } from '../context/fingerprint';
import { AgentRuntimeError } from '../errors/agent-errors';
import { MIAO_SYSTEM_PROMPT } from '../agent/framework-prompt';
import type { SourcedContextContribution } from '../context/context-service';
import { withSkillResourceRead } from '../tools/local-resource-read';
import { createOfferedSkillReader } from '../tools/skills/skill-resource';
import type { AgentManagerOptions } from './agent-manager';
import type { ChildWork } from './child-work';
import type { SkillCatalogue } from './skill-catalogue';
import { HarnessVersionUseLedger } from '../harness/version-use-ledger';

interface SessionHarnessPorts {
  harness: Pick<
    HarnessRuntimeAuthority,
    'store' | 'currentTask' | 'checkpoint' | 'journal' | 'context'
  >;
  skills: { list(): MiaoSkill[] };
  hasSkillSources(): boolean;
  extraContextIds?(): readonly string[];
  content?: () => HarnessCatalogDocument;
  assembly?: HarnessAssemblyContribution;
  baseInstructions?: string;
  scopeRoot(): string | undefined;
  identity(session: MiaoAgentSession): HarnessIdentity;
  canSeeImages(session: MiaoAgentSession): boolean;
  limitations(names: readonly string[], images: boolean, workspaceId?: string): string[];
  isResearch(sessionId: string): boolean;
  researchToolAllowed(name: string, args: unknown): boolean;
  childSummary(sessionId: string, workspaceId: string): string;
  childRelation(sessionId: string): ReturnType<ChildWork['relation']>;
  discoverSkills: SkillCatalogue['discover'];
  /** Discover consumer-defined context files once for a new independent Task. */
  discoverContextSources?(
    task: import('../foundation/contracts/index').HarnessTask,
  ): Promise<ContextSourcesSnapshot>;
  adoptSkill: SkillCatalogue['adopt'];
  preparationFailed(sessionId: string, error: HarnessConfigurationError): void;
  allowUnofficialTools: boolean;
  disposed(): boolean;
  now(): number;
}

/** Owns task-pinned content and its live assembly; no model or domain execution. */
export class SessionHarness {
  readonly contexts = new HarnessContextRegistry<MiaoAgentSession>();
  readonly snapshots: HarnessSnapshots;
  private readonly plans = new Map<string, HarnessPlan>();
  private readonly planTimes = new Map<string, number>();
  private readonly contextRevisions = new Map<string, string>();
  private readonly preparingHarness = new Map<string, Promise<void>>();
  private readonly harness: SessionHarnessPorts['harness'];
  private readonly skills: SessionHarnessPorts['skills'];
  constructor(private readonly port: SessionHarnessPorts) {
    this.harness = port.harness;
    this.skills = port.skills;
    this.snapshots = new HarnessSnapshots(port.harness, (task) => this.harnessContentSource(task));
  }
  plan(sessionId: string): HarnessPlan | undefined {
    return this.plans.get(sessionId);
  }
  /**
   * The tools this Session was actually given, and where that answer came from.
   *
   * The live plan only exists while this process holds the Session. After a restart or an unload
   * the assembled list is still readable from the `harness.assembled` journal record, which is
   * bound to the Task it was assembled for. When neither exists the answer is `null` — "not known",
   * which is a different fact from "this child has no tools".
   */
  assembledTools(sessionId: string): {
    tools: readonly string[];
    source: 'live' | 'persisted';
    taskId: string | null;
    assembledAt: number | null;
  } | null {
    const plan = this.plans.get(sessionId);
    if (plan) {
      const taskId = plan.content?.taskId ?? this.harness.context(sessionId)?.taskId ?? null;
      return {
        tools: plan.toolNames,
        source: 'live',
        taskId: taskId ?? null,
        assembledAt: this.planTimes.get(sessionId) ?? null,
      };
    }
    const rows = allHarnessRecords(this.harness.store, 'journal', {
      sessionId,
      journalTypes: ['harness.assembled'],
    }).filter((row) => row.kind === 'journal' && row.type === 'harness.assembled');
    const last = rows[rows.length - 1];
    if (!last || !Array.isArray(last.data.toolNames)) return null;
    return {
      tools: last.data.toolNames.filter((name): name is string => typeof name === 'string'),
      source: 'persisted',
      taskId: last.taskId ?? null,
      assembledAt: last.createdAt,
    };
  }
  forget(sessionId: string): void {
    this.plans.delete(sessionId);
    this.planTimes.delete(sessionId);
  }
  recordVersions(
    sessionId: string,
    runId: string,
    uses: import('../foundation/contracts/index').VersionUse[],
  ): void {
    const context = this.harness.context(sessionId);
    if (!context) return;
    const ledger = new HarnessVersionUseLedger(
      this.harness.store,
      {
        ...context.binding,
        taskId: context.taskId,
        executionId: context.executionId,
        runId: runId === 'run_unknown' ? null : runId,
      },
      this.port.now,
    );
    if (runId !== 'run_unknown') ledger.record({ kind: 'run', id: runId }, uses);
    ledger.record({ kind: 'task', id: context.taskId }, uses);
  }
  harnessContentSource(
    _task?: import('../foundation/contracts/index').HarnessTask,
    discovered?: readonly MiaoSkill[],
    contextSources?: ContextSourcesSnapshot,
  ) {
    const catalog = structuredClone(
      this.port.content?.() ??
        this.port.assembly?.catalog?.export() ??
        OFFICIAL_HARNESS_CONTENT.export(),
    );
    const userSkills = discovered ?? [];
    const knownIds = new Set(this.skills.list().map((skill) => skill.id)),
      knownNames = new Set(this.skills.list().map((skill) => skill.name.trim().toLowerCase()));
    for (const skill of userSkills) {
      const field = knownIds.has(skill.id)
        ? 'id'
        : knownNames.has(skill.name.trim().toLowerCase())
          ? 'name'
          : null;
      if (field) {
        throw configurationError(new Error('HARNESS_DUPLICATE_SKILL'), {
          source: skill.source ?? 'Harness configuration',
          stage: 'validate',
          field,
        });
      }
      knownIds.add(skill.id);
      knownNames.add(skill.name.trim().toLowerCase());
    }
    for (const profile of catalog.profiles)
      profile.skills.push(...userSkills.map((skill) => skill.id));
    return {
      catalog,
      skills: [...this.skills.list(), ...userSkills],
      contextVersions: this.contexts.versions(),
      ...(contextSources ? { contextSources } : {}),
    };
  }

  async prepareTaskHarness(
    task: import('../foundation/contracts/index').HarnessTask,
    ancestors = new Set<string>(),
  ): Promise<void> {
    if (ancestors.has(task.id))
      throw configurationError(new Error('HARNESS_PARENT_CYCLE'), {
        taskId: task.id,
        source: 'Task-pinned snapshot',
        stage: 'seal',
      });
    const pending = this.preparingHarness.get(task.id);
    if (pending) return pending;
    const work = this.prepareTaskHarnessNow(task, new Set([...ancestors, task.id]));
    this.preparingHarness.set(task.id, work);
    try {
      await work;
    } finally {
      if (this.preparingHarness.get(task.id) === work) this.preparingHarness.delete(task.id);
    }
  }

  async prepareTaskHarnessNow(
    task: import('../foundation/contracts/index').HarnessTask,
    ancestors: Set<string>,
  ): Promise<void> {
    let stage: 'read' | 'validate' | 'seal' = 'read';
    try {
      const current = this.harness.store.get('task', task.id);
      if (
        !current ||
        current.workspaceId !== task.workspaceId ||
        current.sessionId !== task.sessionId ||
        current.agentId !== task.agentId ||
        current.storeId !== task.storeId
      )
        throw new Error('HARNESS_TASK_UNAVAILABLE');
      const existingContent = this.snapshots.read(current);
      // Already committed tasks never reread changing source files or current registries.
      if (existingContent) return;
      if (['cancelled', 'succeeded', 'failed'].includes(current.status))
        throw new Error('HARNESS_PREPARATION_CANCELLED');
      const parent = current.parentTaskId
        ? this.harness.store.get('task', current.parentTaskId)
        : null;
      if (current.parentTaskId && (!parent || parent.workspaceId !== current.workspaceId))
        throw new Error('HARNESS_PARENT_UNAVAILABLE');
      if (parent && !['cancelled', 'succeeded', 'failed'].includes(parent.status))
        await this.prepareTaskHarness(parent, ancestors);
      const parentNow = parent ? this.harness.store.get('task', parent.id)! : null;
      stage = 'validate';
      const inherited = parentNow ? this.snapshots.read(parentNow) : null;
      // Refresh only while first pinning an independent Task. A continuation
      // or child keeps its original catalogue and adopted bodies, even when
      // providers have changed.
      const discovery =
        existingContent || inherited ? null : await this.port.discoverSkills(current);
      // A pre-W2 Task that already executed must not gain new instructions during a
      // migration pin. Only a Task without a prior Execution rediscovers files.
      const contextDiscovery =
        existingContent ||
        inherited ||
        current.checkpoint.lastExecutionId ||
        current.checkpoint.lastRuntimeRunId ||
        !this.port.discoverContextSources
          ? undefined
          : await this.port.discoverContextSources(current);
      const content =
        existingContent ??
        inherited ??
        createHarnessSnapshot(
          this.harnessContentSource(undefined, discovery?.skills, contextDiscovery),
        );
      stage = 'seal';
      this.harness.store.transaction(() => {
        const latest = this.harness.store.get('task', current.id);
        if (
          this.port.disposed() ||
          !latest ||
          ['cancelled', 'succeeded', 'failed'].includes(latest.status) ||
          this.harness.currentTask(current.sessionId)?.id !== current.id
        )
          throw new Error('HARNESS_PREPARATION_CANCELLED');
        if (
          latest.checkpoint.harnessContent &&
          contextHash(latest.checkpoint.harnessContent) !== contextHash(content)
        )
          throw new Error('HARNESS_PREPARE_CONFLICT');
        this.harness.checkpoint(current.id, {
          harnessContent: content,
          harnessPreparationError: null,
          ...(discovery ? { skillDiscoveryIssues: discovery.issues } : {}),
          ...(parentNow?.checkpoint.adoptedSkills
            ? { adoptedSkills: parentNow.checkpoint.adoptedSkills }
            : {}),
        });
        if (!existingContent)
          this.harness.journal(
            current,
            'harness.content_pinned',
            {
              revision: content.revision,
              catalogRevision: new HarnessContentCatalog(content.catalog).revision,
              inheritedFrom: parent?.id ?? null,
              migration: current.checkpoint.lastExecutionId ? 'legacy-task-first-pin' : null,
            },
            current.id,
          );
        if (contextDiscovery)
          this.harness.journal(
            current,
            'harness.context_files_pinned',
            {
              sourceRevision: contextDiscovery.revision,
              files: contextDiscovery.files.length,
              included: contextDiscovery.files.filter(
                (file) => file.status === 'included' || file.status === 'truncated',
              ).length,
              skipped: contextDiscovery.files.filter(
                (file) => file.status === 'skipped' || file.status === 'error',
              ).length,
              totalBytes: contextDiscovery.files.reduce((sum, file) => sum + (file.bytes ?? 0), 0),
              sources: contextDiscovery.sources.map((source) => ({
                sourceId: source.sourceId,
                order: source.order,
                status: source.status,
                reason: source.reason,
              })),
            },
            current.id,
          );
      });
    } catch (error) {
      if (error instanceof AgentRuntimeError && error.code === 'ABORTED') throw error;
      if (
        this.port.disposed() ||
        (error instanceof Error && error.message === 'HARNESS_PREPARATION_CANCELLED')
      )
        throw new AgentRuntimeError(
          'ABORTED',
          'Task preparation stopped before the model or task tools started.',
        );
      const failure = configurationError(error, { stage, taskId: task.id });
      const current = this.harness.store.get('task', task.id);
      if (current && !['cancelled', 'succeeded', 'failed'].includes(current.status)) {
        try {
          this.harness.checkpoint(current.id, { harnessPreparationError: failure.problem });
        } catch {
          /* Preserve the original error if diagnostic persistence also fails. */
        }
      }
      if (!this.port.disposed()) this.port.preparationFailed(task.sessionId, failure);
      throw failure;
    }
  }

  sessionHarnessContent(session: MiaoAgentSession) {
    const task = this.harness.currentTask(session.id);
    return task
      ? (this.snapshots.read(task) ?? this.snapshots.current())
      : this.snapshots.current();
  }

  resolveHarnessPlan(
    session: MiaoAgentSession,
    toolNames: readonly string[],
    definitions?: readonly AgentTool[],
  ): HarnessPlan {
    const content = this.sessionHarnessContent(session);
    const task = this.harness.currentTask(session.id);
    const replacements = (content.contextSources?.files ?? []).filter(
      (file) =>
        file.assembly === 'replace-base' &&
        (file.status === 'included' || file.status === 'truncated') &&
        file.content !== undefined,
    );
    if (replacements.length > 1) throw new Error('CONTEXT_DISCOVERY_REPLACE_CONFLICT');
    return resolveHarness({
      contribution: this.port.assembly,
      catalog: new HarnessContentCatalog(content.catalog),
      snapshot: task?.checkpoint.harnessContent
        ? { taskId: task.id, revision: content.revision }
        : undefined,
      identity: this.port.identity(session),
      baseInstructionsOverride: replacements[0]?.content,
      toolNames,
      definitions,
      allowUnofficialTools: this.port.allowUnofficialTools,
      canSeeImages: this.port.canSeeImages(session),
      skills: content.skills,
      limitations: [
        ...this.port.limitations(toolNames, this.port.canSeeImages(session), session.workspaceId),
        ...(
          (task?.checkpoint.skillDiscoveryIssues ?? []) as Array<{ source: string; issue: string }>
        ).map(
          (issue) =>
            `Skill unavailable: ${issue.source} (${issue.issue}). Other methods remain usable; repair this file before a new task.`,
        ),
      ],
    });
  }

  inspectHarness(sessionId: string): HarnessPlan | null {
    const plan = this.plans.get(sessionId);
    return plan ? (JSON.parse(JSON.stringify(plan)) as HarnessPlan) : null;
  }

  resolveTools: NonNullable<AgentManagerOptions['resolveTools']> = (session, tools) => {
    if (this.port.isResearch(session.id))
      tools = tools.filter((tool) => this.port.researchToolAllowed(tool.name, {}));
    const plan = this.resolveHarnessPlan(
      session,
      tools.map((tool) => tool.name),
      tools,
    );
    const previous = this.plans.get(session.id);
    if (plan.content?.taskId && contextHash(previous) !== contextHash(plan)) {
      const task = this.harness.store.get('task', plan.content.taskId);
      if (task)
        this.harness.journal(
          task,
          'harness.assembled',
          {
            revision: contextHash(plan),
            contentRevision: plan.content.revision,
            toolNames: plan.toolNames,
            capabilityBindings: plan.capabilityBindings,
            sources: plan.content.sources,
            excludedTools: plan.excludedTools,
            excludedInstructions: plan.content.excluded,
            skills: plan.skills,
            profile: {
              id: plan.profile.id,
              version: plan.profile.version,
              role: plan.profile.role,
            },
          },
          task.id,
        );
    }
    this.plans.set(session.id, plan);
    this.planTimes.set(session.id, this.port.now());
    const allowed = new Set(plan.toolNames);
    const scoped = tools.filter((tool) => allowed.has(tool.name));
    return scoped.map((tool) =>
      tool.name === 'file_read' && this.port.hasSkillSources()
        ? withSkillResourceRead(
            tool,
            createOfferedSkillReader(
              this.skills,
              () => {
                const current = this.plans.get(session.id);
                const ids = new Set(current?.skills.map((skill) => skill.id) ?? []);
                return this.sessionHarnessContent(session).skills.filter((skill) =>
                  ids.has(skill.id),
                );
              },
              (skill) => this.port.adoptSkill(session, skill),
            ),
          )
        : tool,
    );
  };

  getPreparationError: NonNullable<AgentManagerOptions['getPreparationError']> = (sessionId) => {
    const task = this.harness.currentTask(sessionId);
    const problem =
      task && !['succeeded', 'failed', 'cancelled'].includes(task.status)
        ? task.checkpoint.harnessPreparationError
        : null;
    if (!problem) return undefined;
    const parsed = ConfigurationProblemSchema.safeParse(problem);
    if (!parsed.success)
      return {
        code: 'HARNESS_CONFIGURATION_ERROR',
        message:
          'The task configuration record cannot be read. Preserve it and ask the owner to inspect it.',
      };
    const error = new HarnessConfigurationError(parsed.data);
    return { code: error.code, message: error.message, details: error.details };
  };

  getPromptIdentity: NonNullable<AgentManagerOptions['getPromptIdentity']> = (session) => {
    const plan = this.resolveHarnessPlan(session, []);
    const content = this.sessionHarnessContent(session);
    return {
      contentRevision: plan.content?.revision,
      contextSourcesRevision: content.contextSources?.revision ?? null,
      baseInstructionsHash: contextHash(
        plan.content?.legacyComposition
          ? null
          : (plan.baseInstructionsOverride ?? this.port.baseInstructions ?? MIAO_SYSTEM_PROMPT),
      ),
      identity: plan.identity,
      profile: plan.profile,
      limitations: plan.limitations,
      research: this.port.isResearch(session.id),
    };
  };

  getSystemPrompt: NonNullable<AgentManagerOptions['getSystemPrompt']> = ({
    toolNames,
    session,
  }) => {
    return composeHarnessPrompt(
      this.port.baseInstructions ?? MIAO_SYSTEM_PROMPT,
      this.resolveHarnessPlan(session, toolNames),
    );
  };

  /** Resolve facts once per request; ContextService owns their projection and provenance. */
  getContextContributions = async (
    session: MiaoAgentSession,
    signal?: AbortSignal,
  ): Promise<SourcedContextContribution[]> => {
    signal?.throwIfAborted();
    const plan = this.plans.get(session.id) ?? this.resolveHarnessPlan(session, []);
    const content = this.sessionHarnessContent(session);
    const versions = { ...this.contexts.versions(), ...content.contextVersions };
    // Plugin pins are checked by Runtime against exact manifests before this read.
    // Registration versions are rebound only for those current, explicitly active plugin providers.
    const extra = this.port.extraContextIds?.() ?? [];
    for (const id of extra) versions[id] = this.contexts.versions()[id]!;
    const providerIds = [...new Set([...(plan.content?.contexts ?? []), ...extra])].filter(
      (id) => this.port.assembly?.contextPolicy?.(id, plan.identity) !== false,
    );
    const context = await this.contexts.readAsync(providerIds, versions, session, { signal });
    const task = this.harness.currentTask(session.id);
    if (task && this.contextRevisions.get(task.id) !== context.revision) {
      this.harness.journal(
        task,
        'harness.context_prepared',
        {
          revision: context.revision,
          sections: context.sections.map(({ id, version, revision, source }) => ({
            id,
            version,
            revision,
            source,
          })),
        },
        task.id,
      );
      this.contextRevisions.set(task.id, context.revision);
    }
    const contributions: SourcedContextContribution[] = context.sections.flatMap((section) =>
      section.contributions.map((contribution) => ({
        ...contribution,
        id: `${section.id}:${contribution.id}`,
        providerId: section.id,
        source: section.source,
      })),
    );
    if (
      task &&
      !['cancelled', 'succeeded', 'failed'].includes(task.status) &&
      this.port.assembly?.taskSkillIds
    ) {
      const visible = new Set(plan.skills.map((skill) => skill.id));
      const offered = content.skills.filter((skill) => visible.has(skill.id));
      const selected = new Set(this.port.assembly.taskSkillIds(task.title, offered));
      for (const skill of offered) {
        if (!selected.has(skill.id)) continue;
        const loaded = await this.port.adoptSkill(session, skill);
        signal?.throwIfAborted();
        const id = 'task-skill:' + skill.id;
        contributions.push({
          id,
          providerId: id,
          kind: 'instruction',
          text: 'Task method (already loaded): ' + skill.id + '\n' + loaded.content,
          source: {
            id,
            version: loaded.version ?? 1,
            trust: 'user',
            uri: 'skill:///' + encodeURIComponent(skill.id),
          },
        });
      }
    }
    contributions.push(...this.contextSourceContributions(content.contextSources));
    const fact = (
      id: string,
      text: string,
      trust: 'framework' | 'host' | 'user',
      keepEmpty = false,
      uri?: string,
    ) => {
      if (!text && !keepEmpty) return;
      contributions.push({
        id,
        kind: 'messages',
        messages: text ? [{ role: 'user', content: text, timestamp: 0 }] : [],
        providerId: id,
        source: { id, version: 1, trust, ...(uri ? { uri } : {}) },
      });
    };
    fact(
      'framework:children',
      this.port.childSummary(session.id, session.workspaceId),
      'host',
      true,
    );
    const child = this.port.childRelation(session.id);
    if (child)
      fact(
        'framework:child-binding',
        `Child ID: ${child.childId}. Parent Agent ID: ${child.parentId}. Parent Session: ${child.parentSessionId}. This Session has an independent transcript and input queue; ending a task does not unload its identity.`,
        'framework',
      );
    signal?.throwIfAborted();
    return contributions;
  };

  /** Pinned file sources for one exact Task; never a live filesystem read. */
  contextSourcesForInspection(
    task: import('../foundation/contracts/index').HarnessTask,
  ): ContextSourcesSnapshot | null {
    return this.snapshots.read(task)?.contextSources ?? null;
  }

  private contextSourceContributions(
    snapshot?: ContextSourcesSnapshot,
  ): SourcedContextContribution[] {
    if (!snapshot) return [];
    const sourceState = new Map(snapshot.sources.map((source) => [source.sourceId, source]));
    return snapshot.files.flatMap((file) => {
      if (file.assembly === 'replace-base') return [];
      if (file.status !== 'included' && file.status !== 'truncated') return [];
      if (file.content === undefined) return [];
      const state = sourceState.get(file.sourceId);
      if (!state || state.status !== 'active') return [];
      const providerId = `context-file:${file.sourceId}`;
      const source = { id: providerId, version: 1 as const, trust: 'host' as const };
      const contribution: SourcedContextContribution =
        file.assembly === 'context'
          ? {
              id: `${providerId}:${file.rootId}:${file.relativePath}`,
              kind: 'messages',
              messages: [{ role: 'user', content: file.content, timestamp: 0 }],
              order: file.order,
              providerId,
              providerOrder: CONTEXT_FILE_PROVIDER_ORDER_BASE + state.order,
              source,
            }
          : {
              id: `${providerId}:${file.rootId}:${file.relativePath}`,
              kind: 'instruction',
              text: file.content,
              order: file.order,
              providerId,
              providerOrder: CONTEXT_FILE_PROVIDER_ORDER_BASE + state.order,
              source,
            };
      return [contribution];
    });
  }

  listSkills: NonNullable<AgentManagerOptions['listSkills']> = (toolNames, session) =>
    this.resolveHarnessPlan(session, toolNames).skills.map(({ id, name, description }) => ({
      id,
      name,
      description,
    }));
}
