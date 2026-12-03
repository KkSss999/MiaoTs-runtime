import { expect, it } from './vitest-compat';
import { renderSkillCatalog, selectSkills, type MiaoSkill } from '../src/skills';

it('offers the skill only when file_read and its required tools are available', () => {
  const skill: MiaoSkill = {
    id: 'method',
    name: 'Method',
    description: 'Use it for work.',
    tools: [],
    content: 'Instructions.',
  };
  const selection = { skills: [skill], allowedIds: ['method'], role: 'workspace' };
  expect(selectSkills({ ...selection, availableTools: [] })).toEqual([]);
  expect(selectSkills({ ...selection, availableTools: ['skill_resource_read'] })).toEqual([]);
  expect(selectSkills({ ...selection, availableTools: ['file_read'] })).toEqual([skill]);
  const prompt = renderSkillCatalog([skill]);
  expect(prompt).toContain('file_read');
  expect(prompt).toContain('skill:///method');
  expect(prompt).not.toContain('skill_resource_read');
});
