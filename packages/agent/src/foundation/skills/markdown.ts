// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { parse } from 'yaml';

import { z } from 'zod';

import type { MiaoSkill } from './skill';

const schema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .optional(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).max(1024),
    tools: z.array(z.string().min(1)).default([]),
    version: z.number().int().positive().default(1),
    roles: z.array(z.string().min(1)).optional(),
    requiredTools: z.array(z.string()).optional(),
    license: z.string().optional(),
    compatibility: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    'allowed-tools': z.array(z.string()).optional(),
    'disable-model-invocation': z.boolean().optional(),
    'user-invocable': z.boolean().optional(),
  })
  .passthrough();

export function markdownDocument(text: string): {
  metadata: unknown;
  body: string;
} {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(input);
  if (!match && /^---\r?\n/.test(input)) throw new Error('MARKDOWN_HEADER_UNTERMINATED');
  if (!match) return { metadata: {}, body: text.trim() };
  let metadata: unknown;
  try {
    metadata = parse(match[1]) ?? {};
  } catch (error) {
    const value = error as { linePos?: Array<{ line: number; col: number }> };
    if (value.linePos)
      value.linePos = value.linePos.map((position) => ({ ...position, line: position.line + 1 }));
    throw error;
  }
  return { metadata, body: match[2].trim() };
}

export function parseSkillMarkdown(text: string, source: string): MiaoSkill {
  if (Buffer.byteLength(text, 'utf8') > 262144) throw new Error('SKILL_TOO_LARGE: ' + source);
  const { metadata, body } = markdownDocument(text),
    value = schema.parse(metadata);
  const name = value.name ?? value.id;
  if (!name) throw new Error('SKILL_NAME_REQUIRED: ' + source);
  const id = value.id ?? name;
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('SKILL_ID_INVALID: ' + source);
  if (!body) throw new Error('SKILL_BODY_EMPTY: ' + source);
  for (const [name, values] of [
    ['tools', value.tools],
    ['roles', value.roles],
    ['requiredTools', value.requiredTools],
  ] as const)
    if (values && new Set(values).size !== values.length)
      throw new Error('SKILL_DUPLICATE_REFERENCE: ' + name);
  return {
    id,
    name,
    description: value.description,
    tools: value.tools,
    version: value.version,
    ...(value.roles ? { roles: value.roles } : {}),
    ...(value.requiredTools ? { requiredTools: value.requiredTools } : {}),
    ...(value.license ? { license: value.license } : {}),
    ...(value.compatibility ? { compatibility: value.compatibility } : {}),
    ...(value.metadata ? { metadata: value.metadata } : {}),
    ...(value['allowed-tools'] ? { allowedTools: value['allowed-tools'] } : {}),
    modelInvocable: value['disable-model-invocation'] !== true,
    ...(value['user-invocable'] === undefined ? {} : { userInvocable: value['user-invocable'] }),
    content: body,
    source,
  };
}
