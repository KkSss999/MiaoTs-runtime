import { resolveOfferedSkill, skillResourceProof } from '../../foundation/skills/catalogue';
import { Type } from '../../model/native/index';
import type { AgentTool } from '../../core';
import { type MiaoSkill, type SkillRegistry } from '../../foundation/skills/skill';

/** Miao's skill tool names, kept in one place like the file tools'. */
const SKILL_RESOURCE_TOOL_NAME = 'skill_resource_read';

/** Read a consumer-supplied, task-pinned Skill including source/version evidence. */
export function createOfferedSkillReader(
  skills: Pick<SkillRegistry, 'list'>,
  visible: () => readonly MiaoSkill[] = () => skills.list(),
  adopt: (skill: MiaoSkill) => Promise<MiaoSkill> = async (skill) => skill,
): AgentTool {
  return {
    name: SKILL_RESOURCE_TOOL_NAME,
    label: 'Read skill',
    description:
      "Read a skill's full instructions. Call this when a task matches one of the " +
      'skills listed in the system prompt, and when a tool fails in a way a skill ' +
      'says it covers. The name must be one of the listed skills.',
    parameters: Type.Object({
      name: Type.String({
        description: 'Skill name exactly as it appears in the available_skills list.',
      }),
    }),
    execute: async (toolCallId, params, signal) => {
      signal?.throwIfAborted();
      const { name } = params as { name: string };
      let skill = resolveOfferedSkill(visible(), name);

      // Thrown, not returned as content — the loop reports a throw as a tool error, and
      // a model that misremembered a name needs a failed call it can correct.
      // The available names are in the message so the correction takes one turn
      // rather than a guess and another failure.
      if (!skill) {
        const available = visible()
          .map((entry) => entry.name)
          .join(', ');
        throw new Error(
          `No skill named "${name}".` +
            (available ? ` Available skills: ${available}.` : ' No skills are registered.'),
        );
      }

      skill = await adopt(skill);
      signal?.throwIfAborted();
      const proof = skillResourceProof(skill);
      return {
        content: [
          { type: 'text', text: skill.content.trim() },
          { type: 'text', text: JSON.stringify({ skillProof: proof }) },
        ],
        details: proof,
      };
    },
  };
}

export function createSkillResourceReadTool(
  skills: Pick<SkillRegistry, 'list'>,
  visible: () => readonly MiaoSkill[] = () => skills.list(),
  adopt: (skill: MiaoSkill) => Promise<MiaoSkill> = async (skill) => skill,
): AgentTool {
  return createOfferedSkillReader(skills, visible, adopt);
}
