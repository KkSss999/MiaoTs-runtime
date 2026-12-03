import { createHash } from 'node:crypto';
import { describe, expect, it } from './vitest-compat';
import type {
  ContextBudget,
  ContextContribution,
  ContextContributionProvider,
  ModelUsage,
  RunBinding,
} from '../src/contracts';
import { ContextManager } from '../src/context/context-manager';
import { canonical, contextHash, toolsFingerprint } from '../src/context/fingerprint';
import { ContextMetricsTracker } from '../src/context/metrics';
import { readProjection, transcriptHash } from '../src/context/projection';
import { RequestPressureMeter } from '../src/context/request-pressure';
import { fauxAssistantMessage } from '../src/model/native/faux';
import type { AgentMessage } from '../src/core/protocol';
import type { Context, Model } from '../src/model/native/types';

const model: Model = {
  id: 'context-model',
  provider: 'fixture',
  api: 'fixture',
  name: 'Context model',
  baseUrl: '',
  reasoning: false,
  input: ['text'],
  contextWindow: 8192,
  maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const usage: ModelUsage = {
  tokens: { input: 20, output: 5, cacheRead: 10, cacheWrite: 0, reasoning: 0, total: 35 },
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe('neutral Context contracts and persisted identity', () => {
  it('preserves the canonical bytes used by existing snapshots', () => {
    const value = { z: undefined, b: [undefined, 1, null], a: { y: 2, x: 1, optional: undefined } };
    const persisted = '{"a":{"x":1,"y":2},"b":[null,1,null]}';
    expect(canonical(value)).toBe(persisted);
    expect(contextHash(value)).toBe(createHash('sha256').update(persisted).digest('hex'));
    expect(canonical(undefined)).toBe('null');
    expect(canonical([2, 1])).toBe('[2,1]');
  });

  it('retains descriptor ordering rules and excludes executable handlers from the schema fingerprint', () => {
    const a = {
      name: 'a',
      description: 'read',
      parameters: { type: 'object', properties: {} },
      execute: () => 'first',
    };
    const b = { name: 'b', description: 'write', parameters: { type: 'object', properties: {} } };
    const persisted =
      '[{"description":"read","name":"a","parameters":{"properties":{},"type":"object"}},{"description":"write","name":"b","parameters":{"properties":{},"type":"object"}}]';
    expect(toolsFingerprint([b, a])).toBe(createHash('sha256').update(persisted).digest('hex'));
    expect(toolsFingerprint([a, b])).toBe(
      toolsFingerprint([{ ...a, execute: () => 'replacement' }, b]),
    );
    expect(toolsFingerprint([a, b])).not.toBe(
      toolsFingerprint([{ ...a, description: 'changed' }, b]),
    );
  });

  it('restores an existing version-1 projection without changing transcript or source hashes', async () => {
    const history: AgentMessage[] = [{ role: 'user', content: 'unchanged source', timestamp: 1 }];
    const persistedSource = '[{"content":"unchanged source","role":"user"}]';
    const persistedHash = createHash('sha256').update(persistedSource).digest('hex');
    const projection = {
      version: 1,
      startIndex: 0,
      sourceCount: 1,
      sourceHash: persistedHash,
      replacements: [],
      nextPruneAt: 1000,
      state: {
        compactions: 0,
        elidedObservations: 0,
        summarizedMessages: 0,
        tokensBefore: 0,
        tokensAfter: 0,
        summarized: false,
      },
    };
    const before = structuredClone(history);
    expect(transcriptHash(history)).toBe(persistedHash);
    const manager = new ContextManager({
      contextWindow: () => model.contextWindow,
      maxOutputTokens: () => model.maxTokens,
    });
    expect(manager.restore(projection, history)).toBe(true);
    await manager.transform(history);
    expect(manager.snapshot(history).sourceHash).toBe(persistedHash);
    expect(history).toEqual(before);
    expect(
      readProjection(projection, [{ ...history[0]!, content: 'edited' } as AgentMessage], 0),
    ).toBeUndefined();
  });

  it('accepts an unbound Session and asynchronous contributions without product identity fields', async () => {
    const binding: RunBinding = { workspaceId: 'workspace', agentId: null, sessionId: 'session' };
    const contribution: ContextContribution = {
      id: 'goal',
      kind: 'messages',
      messages: [{ role: 'user', content: 'inspect the workspace', timestamp: 1 }],
    };
    const provider: ContextContributionProvider = {
      id: 'workspace',
      source: { id: 'workspace', version: 1, trust: 'user' },
      read: async (input) => {
        input.signal.throwIfAborted();
        expect(input.binding).toEqual(binding);
        return [contribution];
      },
    };
    expect(await provider.read({ binding, model, signal: new AbortController().signal })).toEqual([
      contribution,
    ]);
    const budget: ContextBudget = {
      estimatedTokens: 10,
      pressureTokens: 12,
      basis: 'estimate',
      textTokenizer: { id: 'text-only', tokens: 8, exactFor: 'text' },
    };
    expect(budget).not.toHaveProperty('requestTokenizer');
  });

  it('keeps provider usage anchors separate from estimates and invalidates them on a model switch', () => {
    const input: Context = {
      systemPrompt: 'policy',
      messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
    };
    const response = fauxAssistantMessage('hello back');
    const route = { providerId: 'fixture', modelId: model.id };
    const meter = new RequestPressureMeter();
    meter.begin(input, route);
    meter.complete(usage, response);
    const next: Context = { ...input, messages: [...input.messages, response] };
    expect(meter.measure(next, route)).toMatchObject({
      basis: 'usage-anchor',
      pressureTokens: expect.any(Number),
    });
    expect(meter.measure(next, { ...route, modelId: 'different-model' }).basis).toBe('estimate');
    expect(meter.measure({ ...next, systemPrompt: 'new policy' }, route).basis).toBe('estimate');
    const tracker = new ContextMetricsTracker();
    tracker.begin(input, route);
    const metrics = tracker.complete(usage, response, route.providerId, route.modelId);
    expect(metrics).toMatchObject({
      inputTokens: 20,
      cacheReadTokens: 10,
      outputTokens: 5,
      hitRate: 1 / 3,
      prefixHitRate: null,
    });
  });
});
