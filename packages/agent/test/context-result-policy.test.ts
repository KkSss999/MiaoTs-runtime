import { describe, expect, it } from './vitest-compat';
import { spillToolResult } from '../src/context/spill';

describe('host tool-result limits', () => {
  it('uses the neutral limit unless the host selects a different limit', async () => {
    const text = 'a'.repeat(10_000);
    const saved: string[] = [];
    const store = {
      recoveryAvailable: true,
      save: async (value: string) => {
        saved.push(value);
        return 'id';
      },
      read: async () => text,
    };
    const result = { content: [{ type: 'text' as const, text }], details: {} };
    expect(await spillToolResult(result, 'browser_read_text', store)).toBeDefined();
    expect(saved).toEqual([text]);
    expect(
      await spillToolResult(result, 'browser_read_text', store, undefined, {
        browser_read_text: 20_000,
      }),
    ).toBeUndefined();
    expect(await spillToolResult(result, 'other', undefined)).toBeUndefined();
    await expect(spillToolResult(result, 'other', store, undefined, { other: -1 })).rejects.toThrow(
      'CONTEXT_RESULT_LIMIT_INVALID',
    );
  });
});
