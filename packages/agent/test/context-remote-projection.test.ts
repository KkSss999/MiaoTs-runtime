import { describe, expect, it, vi } from './vitest-compat';
import type { AgentMessage } from '../src/core';
import { fauxAssistantMessage, fauxToolCall } from '../src/model/native/index';
import { ContextManager, findCompactionCutIndex } from '../src/context/context-manager';
import { BatchContextPruner } from '../src/context/batch-prune';
import { piCompactionTriggerTokens, resolveCompactionSettings } from '../src/context/settings';

const user = (text: string): AgentMessage => ({ role: 'user', content: text, timestamp: 1 });
const result = (id: string, text = 'evidence'): AgentMessage => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: 'browser_observe',
  content: [{ type: 'text', text }],
  isError: false,
  timestamp: 1,
});
const calls = (...ids: string[]): AgentMessage =>
  fauxAssistantMessage(
    ids.map((id) => ({ ...fauxToolCall('browser_observe', {}), id })),
    { stopReason: 'toolUse' },
  );
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const history = (): AgentMessage[] =>
  Array.from({ length: 8 }, (_, i) => user(`turn ${i}: ${'x'.repeat(2000)}`));
const options = (summarize: (messages: readonly AgentMessage[]) => Promise<string>) => ({
  contextWindow: () => 131072,
  absoluteLimitTokens: () => 1000,
  budget: { keepRecentTokens: 256 },
  summarize,
});

function expectPairedTail(tail: readonly AgentMessage[]): void {
  const seen = new Set<string>();
  for (const message of tail) {
    if (message.role === 'assistant')
      for (const part of message.content) if (part.type === 'toolCall') seen.add(part.id);
    if (message.role === 'toolResult')
      expect(seen.has(message.toolCallId), `orphan ${message.toolCallId}`).toBe(true);
  }
}

describe('context projections across worker serialization', () => {
  it('rejects malformed host observation policies', () => {
    expect(
      () =>
        new ContextManager({
          contextWindow: () => 1000,
          observationPrune: { toolName: 'tool', keep: -1, notice: 'stale' },
        }),
    ).toThrow('CONTEXT_OBSERVATION_POLICY_INVALID');
  });
  it('keeps a standing summary over fresh wire objects and saves against cloned authoritative history', async () => {
    const summarize = vi.fn(async () => 'The original objective and completed evidence.');
    const raw = history(),
      original = wire(raw),
      manager = new ContextManager(options(summarize));
    const projected = await manager.transform(wire(raw));
    expect(await manager.transform(wire(raw))).toEqual(projected);
    const saved = manager.snapshot(wire(raw));
    expect(saved.summary?.text).toContain('original objective');
    const restored = new ContextManager(options(summarize));
    expect(restored.restore(wire(saved), wire(raw))).toBe(true);
    expect(await restored.transform(wire(raw))).toEqual(projected);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(raw).toEqual(original);
    expect(raw).toHaveLength(8);
  });

  it('invalidates an edited covered prefix even when its last covered message stays identical', async () => {
    const summarize = vi.fn(async (_messages: readonly AgentMessage[]) => 'checkpoint');
    const raw = history(),
      manager = new ContextManager(options(summarize));
    await manager.transform(wire(raw));
    const before = manager.snapshot(raw).summary!;
    expect(before.through).toBeGreaterThan(1);
    const edited = wire(raw);
    edited[0] = user('Changed requirement: ' + 'y'.repeat(2000));
    await manager.transform(edited);
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(summarize.mock.calls[1]?.[0]).toEqual(
      edited.slice(0, manager.snapshot(edited).summary!.through),
    );
  });

  it('retains pruned evidence across wire clones, suffix offsets and persisted restoration', () => {
    const raw = [
      user('objective'),
      calls('a'),
      result('a', 'old evidence'),
      calls('b'),
      result('b', 'new evidence'),
    ];
    const original = wire(raw),
      pruner = new BatchContextPruner();
    pruner.prune(
      wire(raw).slice(1),
      { toolName: 'browser_observe', keep: 1, notice: 'superseded' },
      2,
      1,
    );
    const projected = pruner.project(wire(raw));
    expect(JSON.stringify(projected[2])).not.toContain('old evidence');
    expect(projected[4]).toEqual(raw[4]);
    expectPairedTail(projected);
    const snapshot = pruner.snapshot(wire(raw));
    expect(snapshot.replacements.map((item) => item.index)).toEqual([2]);
    const restored = new BatchContextPruner();
    restored.restore(wire(raw), wire(snapshot.replacements), snapshot.nextPruneAt);
    expect(restored.project(wire(raw))).toEqual(projected);
    const edited = wire(raw);
    edited[2] = result('a', 'changed evidence');
    expect(restored.project(edited)[2]).toEqual(edited[2]);
    expect(raw).toEqual(original);
  });

  it('does not apply browser rules without a host policy and preserves failed observations', () => {
    const raw = [
      result('a', 'old'),
      result('b', 'new'),
      { ...result('c', 'failure'), isError: true },
    ];
    const neutral = new BatchContextPruner();
    neutral.prune(raw, undefined);
    expect(neutral.project(raw)).toEqual(raw);
    const configured = new BatchContextPruner();
    configured.prune(raw, { toolName: 'browser_observe', keep: 1, notice: 'superseded' });
    expect(configured.project(raw)[0]).not.toEqual(raw[0]);
    expect(configured.project(raw).slice(1)).toEqual(raw.slice(1));
  });

  it('does not discard effect evidence even if a host configures the wrong tool', () => {
    const raw = [
      { ...result('a', 'write evidence'), details: { receipt: { effect: 'unknown' } } },
      result('b', 'later'),
    ];
    const pruner = new BatchContextPruner();
    pruner.prune(raw, { toolName: 'browser_observe', keep: 0, notice: 'superseded' });
    expect(pruner.project(raw)[0]).toEqual(raw[0]);
  });

  it('keeps independently restored child contexts and resets isolated', async () => {
    const firstSummary = vi.fn(async () => 'First child objective.'),
      secondSummary = vi.fn(async () => 'Second child objective.');
    const first = new ContextManager(options(firstSummary)),
      second = new ContextManager(options(secondSummary));
    const a = history(),
      b = history().map((_, i) => user(`other ${i}: ${'z'.repeat(2000)}`));
    await first.transform(wire(a));
    await second.transform(wire(b));
    const restored = new ContextManager(options(firstSummary));
    expect(restored.restore(wire(first.snapshot(wire(a))), wire(a))).toBe(true);
    expect(restored.restore(wire(second.snapshot(wire(b))), wire(a))).toBe(false);
    second.reset();
    expect(JSON.stringify(await restored.transform(wire(a)))).toContain('First child objective.');
    expect(restored.getState().compactions).toBe(1);
    expect(second.getState().compactions).toBe(0);
    expect(firstSummary).toHaveBeenCalledTimes(1);
  });
});

describe('single-assignment compaction boundaries', () => {
  it('compacts completed parallel batches while keeping pending calls and their results together', async () => {
    const raw: AgentMessage[] = [user('Complete the task; do not replay uncertain writes.')];
    for (let i = 0; i < 8; i++)
      raw.push(
        calls(`a${i}`, `b${i}`),
        result(`b${i}`, 'b'.repeat(1500)),
        result(`a${i}`, 'a'.repeat(1500)),
      );
    raw.push(calls('pending-a', 'pending-b'), result('pending-b', 'latest partial evidence'));
    const original = wire(raw),
      summarize = vi.fn(
        async () => 'Task objective and completed batches; pending writes must not be replayed.',
      );
    const manager = new ContextManager(options(summarize));
    const projected = await manager.transform(wire(raw));
    expect(manager.getState().compactions).toBe(1);
    const cut = manager.snapshot(raw).summary!.through;
    expect(raw[cut]?.role).toBe('assistant');
    expectPairedTail(raw.slice(cut));
    expect(projected).toContainEqual(raw.at(-1));
    expect(projected).toContainEqual(raw.at(-2));
    expect(raw).toEqual(original);
  });

  it('moves a split-turn cut before an unresolved parallel batch', () => {
    const raw = [
      user('objective'),
      calls('a', 'b'),
      result('a'),
      user('updated constraint'),
      result('b'),
      fauxAssistantMessage('continue'),
    ];
    const cut = findCompactionCutIndex(raw, 20);
    expect(cut).toBe(1);
    expect(raw[cut]!.role).toBe('assistant');
    expectPairedTail(raw.slice(cut));
  });

  it('triggers at the routed pressure threshold', async () => {
    for (const [pressure, expected] of [
      [849999, 0],
      [850000, 1],
      [850001, 1],
    ] as const) {
      const summarize = vi.fn(async () => 'Objective and checkpoint.');
      const manager = new ContextManager({
        contextWindow: () => 1_000_000,
        maxOutputTokens: () => 32768,
        requestPressureTokens: (messages) =>
          messages.length >= history().length ? pressure : undefined,
        compaction: { keepRecentTokens: 256 },
        summarize,
      });
      await manager.transform(history());
      expect(manager.getState().compactions, `pressure=${pressure}`).toBe(expected);
      expect(summarize).toHaveBeenCalledTimes(expected);
    }
  });

  it('resolves exact provider/model overrides for the operation route', () => {
    expect(
      resolveCompactionSettings(
        200_000,
        { providerId: 'provider', modelId: 'large' },
        {
          reserveTokens: 12_000,
          modelOverrides: { 'provider/large': { reserveTokens: 64_000, keepRecentTokens: 25_000 } },
        },
      ),
    ).toEqual({ enabled: true, reserveTokens: 64_000, keepRecentTokens: 25_000 });
    expect(
      resolveCompactionSettings(
        200_000,
        { providerId: 'provider', modelId: 'other' },
        {
          reserveTokens: 12_000,
        },
      ),
    ).toEqual({ enabled: true, reserveTokens: 12_000, keepRecentTokens: 32_000 });
  });

  it('uses the resolved reserve, with output admission measured independently', () => {
    expect(piCompactionTriggerTokens(1_000_000, 16_384)).toBe(983_616);
    expect(piCompactionTriggerTokens(131072, 16_384)).toBe(114_688);
    expect(piCompactionTriggerTokens(131072, 16_384)).toBe(114_688);
  });
});
