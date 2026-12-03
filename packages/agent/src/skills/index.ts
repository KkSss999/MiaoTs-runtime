/** Public optional Skills capability: provider contract plus the Node filesystem adapter. */
export type {
  MiaoSkill,
  SkillProvider,
  SkillProviderContext,
  SkillProviderDiscovery,
  SkillProviderIssue,
  SkillSummary,
} from '../foundation/skills';
export { selectSkills, renderSkillCatalog } from '../foundation/skills';
export {
  NodeSkillFilesystemProvider,
  createNodeSkillFilesystemProvider,
} from './providers/node-filesystem';
export type {
  NodeSkillFilesystemProviderOptions,
  SkillFilesystemRoot,
} from './providers/node-filesystem';
