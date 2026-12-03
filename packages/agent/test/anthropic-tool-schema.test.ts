import { describe, expect, it } from './vitest-compat';
import { Check } from 'typebox/value';
import { Type } from '../src/model/native';
import { anthropicInputSchema } from '../src/model/native/providers/anthropic';
import type { AgentTool } from '../src/core';
import { withResultResourceRead, withSkillResourceRead } from '../src/tools/local-resource-read';
import { createNativeTools } from '../src/native-tools';

const composed = (properties: Record<string, unknown>, anyOf: unknown[]) =>
  Type.Unsafe({ type: 'object', anyOf, properties });

function fileReadWithResourceReads(): AgentTool {
  const base: AgentTool = {
    name: 'file_read',
    label: 'Read',
    description: 'Read a file.',
    parameters: Type.Object(
      { path: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
    execute: async () => ({ content: [], details: {} }),
  };
  return withResultResourceRead(
    withSkillResourceRead(base, base),
    { save: async () => 'id', read: async () => '' },
    () => true,
  );
}

/** The shape a host tool declares when one tool offers several operations. */
function hostUnionTool(): AgentTool {
  return {
    name: 'wr_manage',
    label: 'Manage',
    description: 'Manage a work routine.',
    parameters: composed({ routineId: Type.String() }, [
      Type.Object(
        { action: Type.Literal('create'), title: Type.String() },
        { additionalProperties: false },
      ),
      Type.Object(
        { action: Type.Literal('update'), routineId: Type.String(), title: Type.String() },
        { additionalProperties: false },
      ),
    ]),
    execute: async () => ({ content: [], details: {} }),
  };
}

/** Only the top level is restricted; a field may still describe alternatives. */
function assertAnthropicAccepts(schema: unknown): void {
  const wire = schema as Record<string, unknown>;
  expect(wire.type).toBe('object');
  for (const key of ['oneOf', 'anyOf', 'allOf']) expect(wire).not.toHaveProperty(key);
}

describe('the input schema Anthropic receives', () => {
  it('flattens a union tool into properties every branch can use', () => {
    const tool = fileReadWithResourceReads();
    // The tool keeps its exact local contract; only the wire projection is flattened.
    expect(tool.parameters).toMatchObject({ anyOf: expect.any(Array) });
    const wire = anthropicInputSchema(tool.parameters) as Record<string, unknown>;
    assertAnthropicAccepts(wire);
    const properties = wire.properties as Record<string, unknown>;
    for (const key of ['path', 'op', 'resource', 'range', 'maxBytes']) {
      expect(properties).toHaveProperty(key);
    }
    // No field is required by every branch, so none may be claimed as required.
    expect(wire.required).toBeUndefined();
    // Both semantics stay describable; neither is dropped.
    for (const input of [
      { path: 'a.txt' },
      { op: 'read', resource: 'skill:///method' },
      { op: 'read', resource: 'result://temporary/id', maxBytes: 24000 },
    ])
      expect(Check(Type.Unsafe(wire), input)).toBe(true);
  });

  it('flattens host unions and keeps what every operation requires', () => {
    const wire = anthropicInputSchema(hostUnionTool().parameters) as Record<string, unknown>;
    assertAnthropicAccepts(wire);
    const properties = wire.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual(['action', 'routineId', 'title']);
    // `title` and `action` are required by both operations; `routineId` by only one.
    expect((wire.required as string[]).sort()).toEqual(['action', 'title']);
    const accepted = Type.Unsafe(wire);
    expect(Check(accepted, { action: 'create', title: 't' })).toBe(true);
    expect(Check(accepted, { action: 'update', title: 't', routineId: 'r' })).toBe(true);
  });

  it('merges an intersection into one flat object', () => {
    const schema = Type.Unsafe({
      type: 'object',
      allOf: [
        Type.Object({ a: Type.String() }),
        Type.Object({ b: Type.String() }, { additionalProperties: false }),
      ],
    });
    const wire = anthropicInputSchema(schema) as Record<string, unknown>;
    assertAnthropicAccepts(wire);
    expect(Object.keys(wire.properties as Record<string, unknown>).sort()).toEqual(['a', 'b']);
    expect((wire.required as string[]).sort()).toEqual(['a', 'b']);
  });

  it('leaves an ordinary object schema byte-identical', () => {
    const plain = Type.Object({ city: Type.String() });
    expect(anthropicInputSchema(plain)).toBe(plain);
  });

  it('keeps execution on the original schema after the wire projection', () => {
    const tool = fileReadWithResourceReads();
    anthropicInputSchema(tool.parameters);
    // A branch-invalid mix stays rejected locally, exactly as before the projection ran.
    expect(Check(tool.parameters, { op: 'read', resource: 'skill:///method', path: 'a.txt' })).toBe(
      false,
    );
    expect(Check(tool.parameters, { path: 'a.txt' })).toBe(true);
  });
});

describe('the whole native tool surface', () => {
  it('reaches Anthropic without a top-level composition and keeps both file_read semantics', () => {
    const native = createNativeTools({ verifyResult: () => true } as never, {
      lease: async () => Promise.reject(new Error('not dispatched')),
    });
    const fileRead = native.find((tool) => tool.name === 'file_read')!;
    const composed = withResultResourceRead(
      withSkillResourceRead(fileRead, fileRead),
      { save: async () => 'id', read: async () => '' },
      () => true,
    );
    const surface = [composed, ...native.filter((tool) => tool.name !== 'file_read')];
    expect(surface.map((tool) => tool.name).sort()).toEqual([
      'exec',
      'file_edit',
      'file_read',
      'file_write',
    ]);
    for (const tool of surface) {
      const wire = anthropicInputSchema(tool.parameters) as Record<string, unknown>;
      assertAnthropicAccepts(wire);
      expect(wire).toMatchObject({ type: 'object', properties: expect.anything() });
    }
    const wire = anthropicInputSchema(composed.parameters);
    for (const input of [
      { path: 'a.txt' },
      { op: 'read', resource: 'skill:///method' },
      { op: 'read', resource: 'result://temporary/id' },
    ])
      expect(Check(Type.Unsafe(wire), input)).toBe(true);
    // The executing side keeps the exact original contract; only file_read's local schema composes.
    for (const tool of native)
      expect(surface.find((item) => item.name === tool.name)!.parameters).toBe(
        tool.name === 'file_read' ? composed.parameters : tool.parameters,
      );
  });
});
