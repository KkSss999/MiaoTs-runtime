import { describe, expect, it, vi } from './vitest-compat';
import {
  createResultResourceReadTool,
  withSkillResourceRead,
} from '../src/tools/local-resource-read';
const payload = (result: { content: Array<{ type: string; text?: string }> }) =>
  JSON.parse(result.content.find((part) => part.type === 'text')!.text!);
describe('private result resources', () => {
  it('pages UTF-8 on complete characters, advances even with a one-byte budget and refuses a foreign resource scope', async () => {
    const read = vi.fn(async () => '中文尾');
    const tool = createResultResourceReadTool({ save: async () => 'id', read });
    const first = payload(
      await tool.execute('a', { op: 'read', resource: 'result://temporary/id', maxBytes: 1 }),
    );
    expect(first).toMatchObject({
      state: 'ok',
      coverage: 'partial',
      value: { text: '中', range: { offset: 0, nextOffset: 3 } },
    });
    const second = payload(
      await tool.execute('b', {
        op: 'read',
        resource: 'result://temporary/id',
        range: { unit: 'bytes', offset: 3 },
        maxBytes: 3,
      }),
    );
    expect(second.value.text).toBe('文');
    await expect(
      tool.execute('foreign', { op: 'read', resource: 'result://other/id' }),
    ).rejects.toThrow('RESOURCE_INVALID');
    expect(read.mock.calls).toEqual([['id'], ['id']]);
  });
  it('returns a complete offered skill up to the page ceiling by default', async () => {
    const text = 's'.repeat(9000);
    const base = {
      name: 'file_read',
      label: 'Read',
      description: 'Read',
      parameters: { type: 'object' },
      execute: async () => ({ content: [], details: {} }),
    };
    const reader = {
      ...base,
      execute: async () => ({
        content: [{ type: 'text' as const, text }],
        details: { skillProof: { version: '1' } },
      }),
    };
    const page = payload(
      await withSkillResourceRead(base, reader).execute('a', {
        op: 'read',
        resource: 'skill:///method',
      }),
    );
    expect(page.value.text).toHaveLength(9000);
    expect(page.coverage).toBe('full');
  });
  it('honours a range byte limit above the default page and keeps the default when absent', async () => {
    const text = 'x'.repeat(9000);
    const tool = createResultResourceReadTool({ save: async () => 'id', read: async () => text });
    const defaulted = payload(
      await tool.execute('a', { op: 'read', resource: 'result://temporary/id' }),
    );
    expect(defaulted.value.text).toHaveLength(6000);
    expect(defaulted.coverage).toBe('partial');
    expect(defaulted.value.range.nextOffset).toBe(6000);
    const requested = payload(
      await tool.execute('b', {
        op: 'read',
        resource: 'result://temporary/id',
        range: { unit: 'bytes', offset: 0, limit: 9000 },
      }),
    );
    expect(requested.value.text).toHaveLength(9000);
    expect(requested.coverage).toBe('full');
    const legacy = payload(
      await tool.execute('c', { op: 'read', resource: 'result://temporary/id', maxChars: 7000 }),
    );
    expect(legacy.value.text).toHaveLength(7000);
  });
  it('returns a stored screenshot as an image only when asked for that resource', async () => {
    const store = {
      save: async () => 'id',
      read: async () => 'not used',
      readImage: async (id: string) =>
        id === 'shot' ? { base64: 'aGVsbG8=', mimeType: 'image/jpeg' } : null,
    };
    const tool = createResultResourceReadTool(store);
    const read = await tool.execute('a', { op: 'read', resource: 'result://temporary/shot' });
    expect(read.content.map((part) => part.type)).toEqual(['text', 'image']);
    expect(read.content[1]).toMatchObject({
      type: 'image',
      data: 'aGVsbG8=',
      mimeType: 'image/jpeg',
    });
    expect(JSON.parse((read.content[0] as { text: string }).text)).toMatchObject({
      state: 'ok',
      contentType: 'image/jpeg',
      value: { kind: 'image', bytes: 5, imageIncluded: true },
    });
    const stale = JSON.parse(
      (
        await tool.execute('b', {
          op: 'read',
          resource: 'result://temporary/shot',
          version: { versionId: 'x', contentHash: 'a'.repeat(64) },
        })
      ).content.find((part) => part.type === 'text')!.text!,
    );
    expect(stale.code).toBe('RESOURCE_CONFLICT');
  });
  it('keeps an immutable result version and propagates ownership or expiry failures from its session store', async () => {
    const tool = createResultResourceReadTool({
      save: async () => 'id',
      read: async (id) => {
        if (id !== 'owned') throw new Error('CONTEXT_RESULT_UNAVAILABLE');
        return 'evidence';
      },
    });
    const first = payload(
      await tool.execute('a', { op: 'read', resource: 'result://temporary/owned' }),
    );
    const stale = payload(
      await tool.execute('b', {
        op: 'read',
        resource: 'result://temporary/owned',
        version: { versionId: 'x', contentHash: 'a'.repeat(64) },
      }),
    );
    expect(first.version.contentHash).toHaveLength(64);
    expect(stale.code).toBe('RESOURCE_CONFLICT');
    await expect(
      tool.execute('c', { op: 'read', resource: 'result://temporary/foreign' }),
    ).rejects.toThrow('CONTEXT_RESULT_UNAVAILABLE');
  });
});
