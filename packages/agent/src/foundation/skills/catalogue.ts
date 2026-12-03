// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { createHash } from 'node:crypto';

import type { MiaoSkill } from './skill';

export interface SkillCatalogueIssue {
  source: string;
  issue: string;
}

/** Merge consumer-registered and independently discovered Skills, preserving discovery order. */
export function mergeSkillCatalogue(
  registered: readonly MiaoSkill[],
  discovered: { skills: readonly MiaoSkill[]; issues: readonly SkillCatalogueIssue[] },
): { skills: MiaoSkill[]; issues: SkillCatalogueIssue[] } {
  const ids = new Set(registered.map((skill) => skill.id));
  const names = new Set(registered.map((skill) => skill.name.trim().toLowerCase()));
  const skills: MiaoSkill[] = [];
  const issues = [...discovered.issues];
  for (const skill of discovered.skills) {
    const name = skill.name.trim().toLowerCase();
    if (ids.has(skill.id) || names.has(name)) {
      issues.push({ source: skill.source ?? 'Skills', issue: 'HARNESS_DUPLICATE_SKILL' });
      continue;
    }
    ids.add(skill.id);
    names.add(name);
    skills.push({ ...skill, content: '' });
  }
  return { skills, issues };
}

/** Select methods using the existing Harness role, tool, and catalogue rules. */
export function selectSkills(input: {
  skills: readonly MiaoSkill[];
  allowedIds: readonly string[];
  role: string;
  availableTools: readonly string[];
}): MiaoSkill[] {
  const allowed = new Set(input.allowedIds);
  const available = new Set(input.availableTools);
  if (!available.has('file_read')) return [];
  return input.skills.filter(
    (skill) =>
      allowed.has(skill.id) &&
      skill.modelInvocable !== false &&
      (!skill.roles || skill.roles.includes(input.role)) &&
      (!skill.requiredTools || skill.requiredTools.every((tool) => available.has(tool))) &&
      (skill.tools.length === 0 || skill.tools.some((tool) => available.has(tool))),
  );
}

/** A workspace Skill may only be read from its canonical source path and matching id. */
export function assertWorkspaceSkillSource(source: string, id?: string): void {
  const match = /^Skills\/([a-z][a-z0-9-]*)\/SKILL\.md$/.exec(source);
  if (!match || (id !== undefined && match[1] !== id)) throw new Error('SKILL_PATH_FORBIDDEN');
}

/** Canonical SHA-256 matches the historical Runtime digest used by pinned skill records. */
export function skillSnapshotDigest(value: unknown): string {
  const canonical = (item: unknown): string => {
    if (item === undefined) return 'null';
    if (item === null || typeof item !== 'object') return JSON.stringify(item);
    if (Array.isArray(item)) return `[${item.map(canonical).join(',')}]`;
    const object = item as Record<string, unknown>;
    return `{${Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(',')}}`;
  };
  return createHash('sha256').update(canonical(value)).digest('hex');
}

/** Ensure a resource read still matches the catalogue metadata presented for this task. */
export function assertSkillReadMatches(offered: MiaoSkill, read: MiaoSkill): void {
  if (
    offered.providerId !== undefined &&
    (read.providerId !== offered.providerId || read.locator !== offered.locator)
  )
    throw new Error('SKILL_SOURCE_CHANGED: start a new task to refresh the catalog');
  if (offered.source !== undefined) {
    if (offered.providerId === undefined) assertWorkspaceSkillSource(offered.source, offered.id);
    if (read.source !== offered.source)
      throw new Error('SKILL_SOURCE_CHANGED: start a new task to refresh the catalog');
  }
  if (
    read.id !== offered.id ||
    read.name !== offered.name ||
    skillSnapshotDigest(read.roles) !== skillSnapshotDigest(offered.roles) ||
    skillSnapshotDigest(read.tools) !== skillSnapshotDigest(offered.tools) ||
    skillSnapshotDigest(read.requiredTools) !== skillSnapshotDigest(offered.requiredTools)
  )
    throw new Error('SKILL_METADATA_CHANGED: start a new task to refresh the catalog');
}

/** Resolve a model request against the task-visible catalogue, retaining case-insensitive names. */
export function resolveOfferedSkill(
  skills: readonly MiaoSkill[],
  name: string,
): MiaoSkill | undefined {
  const requested = name.trim();
  return skills.find(
    (skill) => skill.name.toLowerCase() === requested.toLowerCase() || skill.id === requested,
  );
}

/** Compact proof returned beside a loaded skill body. */
export function skillResourceProof(skill: MiaoSkill): {
  id: string;
  name: string;
  source: string | null;
  version: number;
  contentDigest: string;
} {
  return {
    id: skill.id,
    name: skill.name,
    source: skill.source ?? skill.providerId ?? null,
    version: skill.version ?? 1,
    contentDigest: skillSnapshotDigest(skill),
  };
}
