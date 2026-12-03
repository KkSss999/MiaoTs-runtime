import { expect, it, vi } from './vitest-compat';
import { Check } from 'typebox/value';
import { Type } from '../src/model/native';
import type { AgentTool } from '../src/core';
import { withResultResourceRead, withSkillResourceRead } from '../src/tools/local-resource-read';
import { FileReadOperationSchema } from '../src/foundation/contracts/file-operations';

it('rejects the removed Memory history operation instead of ignoring it', () => {
  expect(
    FileReadOperationSchema.safeParse({
      op: 'read',
      resource: 'file:///note',
      history: { actions: ['list'] },
    }).success,
  ).toBe(false);
});

it('exposes native file, offered skill and private result reads in the actual tool schema', async () => {
  const readFile = vi.fn(async () => ({
    content: [{ type: 'text' as const, text: 'native' }],
    details: {},
  }));
  const base: AgentTool = {
    name: 'file_read',
    label: 'Read',
    description: 'File',
    parameters: Type.Object(
      { path: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
    execute: readFile,
  };
  const readSkill = vi.fn(async () => ({
    content: [{ type: 'text' as const, text: 'skill body' }],
    details: {},
  }));
  const readResult = vi.fn(async () => 'saved result');
  const tool = withResultResourceRead(
    withSkillResourceRead(base, { ...base, execute: readSkill }),
    { save: async () => 'id', read: readResult },
  );
  expect(tool.parameters).toMatchObject({ type: 'object' });
  for (const input of [
    { path: 'a.txt' },
    { op: 'read', resource: 'skill:///method' },
    { op: 'read', resource: 'result://temporary/id' },
    { op: 'read', resource: 'result://temporary/id', maxBytes: 24000 },
    {
      op: 'read',
      resource: 'result://temporary/id',
      range: { unit: 'bytes', offset: 0, limit: 24000 },
    },
  ])
    expect(Check(tool.parameters, input)).toBe(true);
  expect(Check(tool.parameters, { op: 'read', resource: 'skill:///method', path: 'a.txt' })).toBe(
    false,
  );
  expect(Check(tool.parameters, { op: 'read', resource: 'file:///a.txt' })).toBe(false);
  expect(
    Check(tool.parameters, {
      op: 'read',
      resource: 'result://temporary/id',
      range: { unit: 'bytes', offset: 0, limit: 24001 },
    }),
  ).toBe(false);
  expect(
    Check(tool.parameters, {
      op: 'read',
      resource: 'result://temporary/id',
      maxBytes: 24001,
    }),
  ).toBe(false);
  await tool.execute('file', { path: 'a.txt' });
  await tool.execute('skill', { op: 'read', resource: 'skill:///method' });
  await tool.execute('result', { op: 'read', resource: 'result://temporary/id' });
  expect(readFile).toHaveBeenCalledOnce();
  expect(readSkill).toHaveBeenCalledOnce();
  expect(readResult).toHaveBeenCalledWith('id');
});

it('checks the current model before returning retained image pixels', async () => {
  let allowed = true;
  const base: AgentTool = {
    name: 'file_read',
    label: 'Read',
    description: 'Read',
    parameters: Type.Object({ path: Type.String() }),
    execute: async () => ({ content: [], details: {} }),
  };
  const tool = withResultResourceRead(
    base,
    {
      save: async () => 'id',
      read: async () => '',
      readImage: async () => ({ base64: 'aW1hZ2U=', mimeType: 'image/png' }),
    },
    () => allowed,
  );
  expect(
    (await tool.execute('one', { op: 'read', resource: 'result://temporary/id' })).content,
  ).toContainEqual({ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' });
  allowed = false;
  const denied = await tool.execute('two', { op: 'read', resource: 'result://temporary/id' });
  expect(denied.details).toMatchObject({
    state: 'unavailable',
    code: 'CONTEXT_RESULT_IMAGE_UNAVAILABLE',
  });
  expect(denied.content.every((item) => item.type !== 'image')).toBe(true);
});
