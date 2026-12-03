// Framework dependency slice; preserves legacy persisted shapes during adoption.
export {
  type MiaoSkill,
  renderSkillCatalog,
  SkillSnapshotSchema,
  SkillRegistry,
  renderToolInventory,
  renderLimitations,
  composeSystemPrompt,
  type ComposeSystemPromptOptions,
} from './skill';

export { parseSkillMarkdown, markdownDocument } from './markdown';
export type {
  SkillProvider,
  SkillProviderContext,
  SkillProviderDiscovery,
  SkillProviderIssue,
  SkillSummary,
} from './provider';

export {
  selectSkills,
  mergeSkillCatalogue,
  assertWorkspaceSkillSource,
  assertSkillReadMatches,
  skillSnapshotDigest,
  resolveOfferedSkill,
  skillResourceProof,
} from './catalogue';
