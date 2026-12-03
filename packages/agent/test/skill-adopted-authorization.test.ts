import { expect, it, vi } from './vitest-compat';
import { SkillCatalogue, type SkillCataloguePort } from '../src/runtime/skill-catalogue';
import { skillSnapshotDigest } from '../src/foundation/skills/catalogue';
import type { MiaoAgentSession, HarnessTask } from '../src/foundation/contracts';
import type { MiaoSkill } from '../src/foundation/skills';

it('checks current permission on every read of a pinned Skill without reopening the source', async () => {
  const skill: MiaoSkill = {
    id: 'method',
    name: 'Method',
    description: 'Method',
    tools: [],
    content: 'original',
    providerId: 'source',
    locator: 'method',
    version: 1,
  };
  const task = {
    id: 'task',
    workspaceId: 'ws',
    status: 'running',
    checkpoint: {
      harnessContent: {},
      adoptedSkills: { method: { skill, digest: skillSnapshotDigest(skill) } },
    },
  } as unknown as HarnessTask;
  let allowed = true;
  const load = vi.fn(async () => ({ ...skill, content: 'new source' }));
  const authorizeRead = vi.fn(async () => {
    if (!allowed) throw new Error('REVOKED');
  });
  const provider = {
    id: 'source',
    discover: async () => ({ skills: [], issues: [] }),
    load,
    authorizeRead,
  };
  const port = {
    scopeRoot: () => '/workspace',
    skillProviders: () => [provider],
    currentTask: () => task,
    disposed: () => false,
    offersSkill: () => true,
  } as unknown as SkillCataloguePort;
  const catalogue = new SkillCatalogue(port);
  const session = { id: 'session' } as MiaoAgentSession;
  expect((await catalogue.adopt(session, skill)).content).toBe('original');
  allowed = false;
  await expect(catalogue.adopt(session, skill)).rejects.toThrow('REVOKED');
  allowed = true;
  expect((await catalogue.adopt(session, skill)).content).toBe('original');
  expect(authorizeRead).toHaveBeenCalledTimes(3);
  expect(load).not.toHaveBeenCalled();
});
