// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

/** Consumer-owned Skill content; providers are explicit and the framework ships no Skill catalog. */
export interface MiaoSkill {
  /** Consumer repository-relative authoring source, when available. */
  source?: string;
  /** Provider which owns an externally discovered skill body. */
  providerId?: string;
  /** Stable provider-owned lookup key; never interpreted as a filesystem path by the framework. */
  locator?: string;
  /** Agent Skills metadata; allowed-tools is descriptive and never grants authority. */
  license?: string;
  compatibility?: string;
  metadata?: Readonly<Record<string, unknown>>;
  allowedTools?: readonly string[];
  /** Visibility preferences only; Host tool policy remains authoritative. */
  modelInvocable?: boolean;
  userInvocable?: boolean;
  /** Consumer-defined stable identifier. */
  id: string;
  /** Model-visible name, and the name resolved by the offered skill resource. */
  name: string;
  /**
   * One line: when to use this skill, and what it covers when things go wrong.
   *
   * This is the whole of what the model sees before deciding to load the skill,
   * so it is a discovery hook rather than a summary: a model that has just been
   * handed a `STALE_SNAPSHOT` error has to be able to tell from this line alone
   * that there is something to read.
   */
  description: string;
  /** Tool names this skill teaches. Listed when ANY of them is registered. */
  tools: string[];
  /** Full instructions. Returned by `file_read` for an offered skill; never put in the prompt. */
  content: string;
  /** Optional manifest constraints; old playbooks remain compatible. */
  version?: number;
  /** Consumer-defined applicability labels; MiaoTs does not own their vocabulary. */
  roles?: readonly string[];
  requiredTools?: readonly string[];
}

export class SkillRegistry {
  private readonly skills = new Map<string, MiaoSkill>();

  register(skill: MiaoSkill): void {
    if (this.skills.has(skill.id)) {
      throw new Error(`Skill already registered: ${skill.id}`);
    }
    this.skills.set(skill.id, skill);
  }

  registerAll(skills: readonly MiaoSkill[]): void {
    for (const skill of skills) this.register(skill);
  }

  list(): MiaoSkill[] {
    return [...this.skills.values()];
  }

  get(id: string): MiaoSkill | undefined {
    return this.skills.get(id);
  }

  /**
   * A skill by its model-visible name, used by the offered skill resource reader.
   *
   * Names are matched case-insensitively: the catalogue is prose the model is
   * quoting back, and failing a read over `browser` versus `Browser` would cost
   * a turn to punish a difference that carries no meaning.
   */
  byName(name: string): MiaoSkill | undefined {
    const wanted = name.trim().toLowerCase();
    return this.list().find((skill) => skill.name.toLowerCase() === wanted);
  }

  /** Skills relevant to the tools that are actually available. */
  forTools(toolNames: readonly string[]): MiaoSkill[] {
    const available = new Set(toolNames);
    return this.list().filter(
      (skill) => skill.modelInvocable !== false && skill.tools.some((tool) => available.has(tool)),
    );
  }

  clear(): void {
    this.skills.clear();
  }
}

/**
 * Escape for the catalogue's XML-ish block.
 *
 * Escape names and descriptions wrapped in tags.
 */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * The catalogue: what skills exist, and how to read one.
 *
 * Deliberately states the tool by name. A model that has just hit an error it
 * does not know how to recover from is the intended reader, and it needs an
 * action it can take, not a topic it could have researched.
 */
export function renderSkillCatalog(
  skills: readonly (Pick<MiaoSkill, 'name' | 'description'> & Partial<Pick<MiaoSkill, 'id'>>)[],
): string {
  if (skills.length === 0) return '';

  const lines = [
    'Skills provide specialised instructions for specific tasks. The instructions',
    'themselves are not in this prompt — when a task matches a skill below, call',
    '`file_read` with `{ "op": "read", "resource": "skill:///id" }` using the offered resource before you start it, and again when a tool',
    'fails in a way the skill covers.',
    '',
    '<available_skills>',
  ];
  for (const skill of [...skills].sort((a, b) => a.name.localeCompare(b.name))) {
    lines.push('  <skill>');
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <resource>skill:///${encodeURIComponent(skill.id ?? skill.name)}</resource>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push('  </skill>');
  }
  lines.push('</available_skills>');

  return lines.join('\n');
}

/**
 * Families a tool name is grouped under in the inventory, in reading order.
 *
 * Prefix matching, so a new tool joins its family by being named consistently rather than
 * by being added to a list here. A name matching no family is still listed — under `other`,
 * at the end — because the inventory's whole job is to be complete, and an unlisted tool is
 * indistinguishable from an absent one.
 */
const TOOL_FAMILIES: ReadonlyArray<{ label: string; prefix: string }> = [
  { label: 'browser', prefix: 'browser_' },
  { label: 'workflow', prefix: 'workflow_' },
  { label: 'files', prefix: 'file_' },
  { label: 'skills', prefix: 'skill_' },
];

/**
 * The tools this session actually has, stated as a fact.
 *
 * Miao's skills describe how to use a family of tools, and a skill is listed when *any* of
 * its tools is registered — so a skill's prose can mention a tool the session does not have,
 * and a model reading it has no way to tell which parts apply. The tool schemas are sent with
 * every request, but presence in a schema list is not the same statement as "this is all of
 * them, and nothing else exists", and a model that has just read a playbook naming a tool
 * will call it. That is the failure this prevents: claiming a capability the session does not
 * have, or overlooking one it does.
 */
export function renderToolInventory(toolNames: readonly string[]): string {
  if (toolNames.length === 0) return '';

  const grouped = new Map<string, string[]>();
  const ungrouped: string[] = [];
  for (const name of [...toolNames].sort()) {
    const family = TOOL_FAMILIES.find((entry) => name.startsWith(entry.prefix));
    if (!family) {
      ungrouped.push(name);
      continue;
    }
    grouped.set(family.label, [...(grouped.get(family.label) ?? []), name]);
  }

  const lines = [
    '<your_tools>',
    'The complete set of tools registered for this session. Treat it as authoritative: if a',
    'tool is not listed here you do not have it in this session. Do not call it, do not claim',
    'to have used it, and do not offer to use it later — say what you cannot do and what you',
    'can. A skill you read may describe a tool that is not listed; that part does not apply.',
    '',
  ];
  for (const { label } of TOOL_FAMILIES) {
    const names = grouped.get(label);
    if (names && names.length > 0) lines.push(`  ${label}: ${names.join(', ')}`);
  }
  if (ungrouped.length > 0) lines.push(`  other: ${ungrouped.join(', ')}`);
  lines.push('</your_tools>');

  return lines.join('\n');
}

/**
 * What this session cannot do, and why.
 *
 * The reasons come from the caller and are never inferred here. This module can see which
 * tools are missing but not what they are missing for, and a guessed reason is a fresh claim
 * to get wrong: a note saying the screenshot is withheld because the model cannot see would
 * be false in a session that has no browser tools at all, which is a worse answer than
 * saying nothing.
 */
export function renderLimitations(limitations: readonly string[]): string {
  if (limitations.length === 0) return '';
  return [
    '<what_you_cannot_do_here>',
    'Settings of this session, not failures to work around. Do not attempt a way round them,',
    'and do not promise these things for later.',
    ...limitations.map((limitation) => `  - ${limitation}`),
    '</what_you_cannot_do_here>',
  ].join('\n');
}

export interface ComposeSystemPromptOptions {
  /** Stated reasons a capability is absent. Omitted when the reason is not known. */
  limitations?: readonly string[];
}

/**
 * Compose the system prompt: Miao's base, this session's tools, what it cannot do, then the
 * skills relevant to the tools it has.
 *
 * Every section after the base is derived from the tool names, and the tool names are the
 * session's real ones — so the prompt cannot describe a session other than the one being run.
 * That is why `refreshToolsFor` recomputes it whenever the tool set changes: a prompt that
 * outlives the tool set it was written for is the staleness this was added to remove.
 *
 * Skills are filtered by tool set, so a session with no browser tools is never told about the
 * browser skill — the catalogue is the model's only map, and a map listing places it cannot
 * go is worse than a shorter one.
 */
export function composeSystemPrompt(
  base: string,
  skills: readonly MiaoSkill[],
  toolNames: readonly string[],
  options: ComposeSystemPromptOptions = {},
): string {
  const applicable = skills.filter(
    (skill) =>
      skill.modelInvocable !== false && skill.tools.some((tool) => toolNames.includes(tool)),
  );

  return [
    base,
    renderToolInventory(toolNames),
    renderLimitations(options.limitations ?? []),
    renderSkillCatalog(applicable),
  ]
    .filter((section) => section.length > 0)
    .join('\n\n');
}

/** Stored-task wire shape; accepts the historical stable-id form for compatibility. */
export const SkillSnapshotSchema = z
  .object({
    source: z.string().optional(),
    providerId: z.string().min(1).optional(),
    locator: z.string().min(1).optional(),
    license: z.string().optional(),
    compatibility: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    allowedTools: z.array(z.string()).optional(),
    modelInvocable: z.boolean().optional(),
    userInvocable: z.boolean().optional(),
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string(),
    content: z.string(),
    tools: z.array(z.string()),
    version: z.number().int().positive().optional(),
    roles: z.array(z.string().min(1)).optional(),
    requiredTools: z.array(z.string()).optional(),
  })
  .strict();
