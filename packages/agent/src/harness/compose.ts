import type { AgentIdentityRecord } from '../sessions/agent-identity';
import { contextHash } from '../context/fingerprint';
import type { AgentTool } from '../core';
import type { OfficialToolContract, MiaoAgentSession } from '../foundation/contracts/index';
import type { MiaoSkill } from '../foundation/skills/index';
import { OFFICIAL_HARNESS_CONTENT, toolCapability } from './profiles';
import type { HarnessIdentity, HarnessPlan, HarnessProfile, HarnessRole } from './types';
import type { HarnessContentCatalog } from './content';

export interface HarnessToolResolution {
  reason?: string;
  capability?: string;
  contract?: OfficialToolContract;
}
export interface HarnessSkillSelection {
  skills: readonly MiaoSkill[];
  allowedIds: readonly string[];
  role: HarnessRole;
  availableTools: readonly string[];
}
/** Optional policy and content contributions; they never replace lifecycle or effect authority. */
export interface HarnessAssemblyContribution {
  catalog?: HarnessContentCatalog;
  profile?: HarnessProfile;
  identityRole?(identity: HarnessIdentity): HarnessRole;
  validateIdentity?(identity: HarnessIdentity): void;
  toolPolicy?(
    name: string,
    identity: HarnessIdentity,
    options: { allowUnofficialTools: boolean; canSeeImages: boolean },
  ): HarnessToolResolution;
  /** A host may omit a context provider for this identity before reading or authorizing it. */
  contextPolicy?(providerId: string, identity: HarnessIdentity): boolean;
  modules?: HarnessPlan['modules'];
  selectSkills?(input: HarnessSkillSelection): readonly MiaoSkill[];
  /** Host-selected methods to load locally for the current task. Only offered skills can be adopted. */
  taskSkillIds?(title: string, offered: readonly MiaoSkill[]): readonly string[];
  renderSkills?(skills: HarnessPlan['skills']): string;
  limitations?(input: {
    identity: HarnessIdentity;
    toolNames: readonly string[];
    canSeeImages: boolean;
  }): readonly string[];
  /** Only explicit legacy composition may suppress the caller's base instructions. */
  omitBaseInstructions?: boolean;
}

export function harnessIdentity(
  session: MiaoAgentSession,
  owner?: AgentIdentityRecord,
): HarnessIdentity {
  if (owner && (owner.id !== session.agentId || owner.workspaceId !== session.workspaceId))
    throw new Error('Harness binding must match the authoritative Agent and workspace.');
  return {
    sessionId: session.id,
    workspaceId: session.workspaceId,
    agentId: owner?.id ?? null,
    // Existing binding columns remain opaque references; an unbound worker is still an Agent.
    storeId: owner?.bindingId ?? null,
    role: 'workspace',
  };
}

export function resolveHarness(input: {
  identity: HarnessIdentity;
  toolNames: readonly string[];
  skills?: readonly MiaoSkill[];
  limitations?: readonly string[];
  profile?: HarnessProfile;
  definitions?: readonly Pick<AgentTool, 'name' | 'parameters'>[];
  allowUnofficialTools?: boolean;
  /** Capability of the actual Session model; absent means image input is unavailable. */
  canSeeImages?: boolean;
  catalog?: HarnessContentCatalog;
  snapshot?: { taskId: string; revision: string };
  contribution?: HarnessAssemblyContribution;
  /** Pinned consumer text replacing only the caller's base framework preamble. */
  baseInstructionsOverride?: string;
}): HarnessPlan {
  const contribution = input.contribution;
  const catalog = input.catalog ?? contribution?.catalog ?? OFFICIAL_HARNESS_CONTENT;
  let identity = { ...input.identity };
  if (!/^[a-z][a-z0-9-]*$/.test(identity.role) || !identity.sessionId || !identity.workspaceId)
    throw new Error('Invalid Harness identity binding.');
  // Historical snapshots carry their own catalog. The Host declares a legacy role through
  // `legacyRole`; the framework only checks that the pinned catalog can still serve it, so no
  // consumer's profile naming is hardcoded here and any consumer's history pins the same way.
  const legacyRole = identity.legacyRole;
  const pinnedLegacy = Boolean(input.snapshot && legacyRole && catalog.hasProfile(legacyRole));
  identity.role =
    contribution?.identityRole?.(identity) ??
    (pinnedLegacy ? legacyRole! : catalog.hasProfile(identity.role) ? identity.role : 'workspace');
  contribution?.validateIdentity?.(identity);
  const available = new Map<string, HarnessToolResolution>();
  const excludedTools: { name: string; reason: string }[] = [];
  for (const name of input.toolNames) {
    if (!name.trim() || available.has(name) || excludedTools.some((entry) => entry.name === name))
      throw new Error('Invalid or duplicate Harness tool: ' + name);
    const resolution =
      contribution?.toolPolicy?.(name, identity, {
        allowUnofficialTools: input.allowUnofficialTools === true,
        canSeeImages: input.canSeeImages === true,
      }) ?? {};
    if (resolution.reason) excludedTools.push({ name, reason: resolution.reason });
    else available.set(name, resolution);
  }
  const toolNames = [...available.keys()].sort();
  const selected = catalog.resolve(identity.role, toolNames);
  const profile = input.profile ??
    contribution?.profile ?? {
      id: selected.profile.id,
      version: selected.profile.version,
      role: identity.role,
      instructions: selected.text,
    };
  if (
    profile.role !== identity.role ||
    !profile.id ||
    !Number.isInteger(profile.version) ||
    profile.version < 1
  )
    throw new Error('Harness profile does not match the bound role or version.');
  if (selected.profile.skills.length && !contribution?.selectSkills)
    throw new Error('HARNESS_SKILL_ADAPTER_REQUIRED');
  const skills =
    contribution?.selectSkills?.({
      skills: input.skills ?? [],
      allowedIds: selected.profile.skills,
      role: identity.role,
      availableTools: toolNames,
    }) ?? [];
  const skillIds = new Set<string>(),
    skillNames = new Set<string>();
  for (const skill of skills) {
    const name = skill.name.trim().toLowerCase();
    if (
      !skill.id ||
      !name ||
      skillIds.has(skill.id) ||
      skillNames.has(name) ||
      !Number.isInteger(skill.version ?? 1) ||
      (skill.version ?? 1) < 1
    )
      throw new Error('Invalid or ambiguous Harness skill: ' + skill.id);
    skillIds.add(skill.id);
    skillNames.add(name);
  }
  const capabilities = new Map<string, string[]>();
  for (const name of toolNames) {
    const capability = available.get(name)?.capability ?? toolCapability(name);
    capabilities.set(capability, [...(capabilities.get(capability) ?? []), name]);
  }
  const visibleSkills = skills.map(({ id, name, description, version }) => ({
    id,
    name,
    description,
    version: version ?? 1,
  }));
  return {
    identity,
    profile: { ...profile },
    toolNames,
    excludedTools,
    content: {
      state: input.snapshot ? 'sealed' : 'preview',
      revision: catalog.revision,
      sources: selected.references,
      excluded: selected.excluded,
      contexts: selected.profile.contexts,
      ...input.snapshot,
      ...(pinnedLegacy || contribution?.omitBaseInstructions ? { legacyComposition: true } : {}),
    },
    modules: [...(contribution?.modules ?? [])].map((module) => ({
      ...module,
      dependencies: [...module.dependencies],
    })),
    capabilityBindings: toolNames.flatMap((name) => {
      const contract = available.get(name)?.contract;
      if (!contract) return [];
      const definition = input.definitions?.find((item) => item.name === name);
      return [
        {
          name,
          contractId: contract.id,
          contractVersion: contract.contractVersion,
          implementationVersion: contract.implementationVersion,
          resultSchemaId: contract.resultSchemaId,
          resultVersion: contract.resultVersion,
          inputSchemaFingerprint: definition ? contextHash(definition.parameters) : null,
        },
      ];
    }),
    toolContracts: toolNames.flatMap((name) => {
      const contract = available.get(name)?.contract;
      return contract ? [contract] : [];
    }),
    unknownToolNames: toolNames.filter((name) => !available.get(name)?.contract),
    skills: visibleSkills,
    ...(contribution?.renderSkills && visibleSkills.length
      ? { skillInstructions: contribution.renderSkills(visibleSkills) }
      : {}),
    ...(input.baseInstructionsOverride !== undefined &&
    !(pinnedLegacy || contribution?.omitBaseInstructions)
      ? { baseInstructionsOverride: input.baseInstructionsOverride }
      : {}),
    capabilities: [...capabilities].map(([name, tools]) => ({ name, tools })),
    limitations: [
      ...(input.limitations ?? []),
      ...(contribution?.limitations?.({
        identity,
        toolNames,
        canSeeImages: input.canSeeImages === true,
      }) ?? []),
    ],
  };
}

export function composeHarnessPrompt(baseInstructions: string, plan: HarnessPlan): string {
  const inventory = plan.toolNames.length
    ? [
        '<available_tools>',
        'Use only the capabilities supplied for this session.',
        ...plan.toolNames.map((name) => JSON.stringify(name)),
        '</available_tools>',
      ].join('\n')
    : '';
  const limitations = plan.limitations.length
    ? [
        '<capability_limits>',
        ...plan.limitations.map((value) => JSON.stringify(value)),
        '</capability_limits>',
      ].join('\n')
    : '';
  const base = plan.baseInstructionsOverride ?? baseInstructions;
  return [
    plan.content?.legacyComposition ? '' : base,
    `## Harness profile: ${plan.profile.id} v${plan.profile.version}\n${plan.profile.instructions}`,
    inventory,
    limitations,
    plan.skillInstructions ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
