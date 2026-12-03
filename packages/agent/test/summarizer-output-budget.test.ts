import { describe, expect, it, vi } from './vitest-compat';
import { createSummarizer } from '../src/context/summarizer';
import type { CompactionSummaryRequest } from '../src/context/context-manager';
import {
  createModels,
  fauxAssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from '../src/model/native';

const model: Model = {
  id: 'summary',
  name: 'Summary model',
  provider: 'fixture',
  api: 'fixture',
  baseUrl: '',
  reasoning: false,
  input: ['text'],
  contextWindow: 8192,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const messages = [{ role: 'user' as const, content: 'Earlier work', timestamp: 1 }];
function invocation(text = 'checkpoint') {
  return vi.fn(async (_route: Model, _context: Context, _settings: SimpleStreamOptions) =>
    fauxAssistantMessage(text),
  );
}

describe('summary output allowance', () => {
  it('preserves the asynchronously prepared chat prefix ahead of the summary instruction', async () => {
    const invoke = invocation();
    const chat = { systemPrompt: 'Projected chat instructions', messages, tools: [] };
    const summarize = createSummarizer(createModels(), model, 512, invoke, {
      context: async () => chat,
    });
    await summarize(messages, undefined);
    const sent = invoke.mock.calls[0]![1];
    expect({ ...sent, messages: sent.messages.slice(0, -1) }).toEqual(chat);
  });

  it('requests structured checkpoints and updates an earlier checkpoint', async () => {
    const invoke = invocation();
    const summarize = createSummarizer(createModels(), model, 10_000, invoke);
    await summarize(messages, 'Earlier checkpoint');
    const prompt = JSON.stringify(invoke.mock.calls[0]?.[1].messages);
    for (const section of [
      '## Goal',
      '## Constraints & Preferences',
      '## Progress',
      '### Done',
      '### In Progress',
      '### Blocked',
      '## Key Decisions',
      '## Next Steps',
      '## Critical Context',
    ])
      expect(prompt).toContain(section);
    expect(prompt).toContain('Update the preceding checkpoint');
    expect(prompt).toContain('Earlier checkpoint');
    expect(prompt).toContain('unknown effect');
  });

  it('bounds reserve-derived output by the current known model cap', async () => {
    const invoke = invocation();
    const summarize = createSummarizer(createModels(), model, 10_000, invoke);
    expect(await summarize(messages, undefined)).toMatchObject({ text: 'checkpoint' });
    expect(invoke.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 128 });
  });

  it('does not increase a smaller reserve-derived allowance', async () => {
    const invoke = invocation();
    await createSummarizer(createModels(), model, 100, invoke)(messages, undefined);
    expect(invoke.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 80 });
  });

  it.each([0, Number.NaN, Number.POSITIVE_INFINITY])(
    'uses the explicit reserve without inventing a model cap when maxTokens=%s is unknown',
    async (maxTokens) => {
      const route = { ...model, maxTokens },
        invoke = invocation();
      await createSummarizer(createModels(), route, 200, invoke)(messages, undefined);
      expect(invoke.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 160 });
      expect(route.maxTokens).toBe(maxTokens);
    },
  );

  it('resolves a changed model cap on the next summary request', async () => {
    let selected = model;
    const invoke = invocation();
    const summarize = createSummarizer(createModels(), () => selected, 10_000, invoke);
    await summarize(messages, undefined);
    selected = { ...model, maxTokens: 64 };
    await summarize(messages, undefined);
    expect(invoke.mock.calls.map((call) => call[2]?.maxTokens)).toEqual([128, 64]);
  });

  it.each([0, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses invalid reserve %s before invoking a model',
    async (reserve) => {
      const invoke = invocation('must not run');
      await expect(
        createSummarizer(createModels(), model, reserve, invoke)(messages, undefined),
      ).rejects.toThrow('SUMMARY_TOKEN_BUDGET_INVALID');
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it('does not round a known sub-token model allowance up beyond its cap', async () => {
    const invoke = invocation('must not run');
    await expect(
      createSummarizer(
        createModels(),
        { ...model, maxTokens: 0.5 },
        200,
        invoke,
      )(messages, undefined),
    ).rejects.toThrow('SUMMARY_MODEL_OUTPUT_LIMIT_INVALID');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('uses the captured route, focus instructions, file context and provider usage', async () => {
    let captured: Context | undefined;
    const response = {
      ...fauxAssistantMessage('focused checkpoint'),
      usage: {
        input: 12,
        output: 3,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
      },
    };
    const invoke = vi.fn(async (_route: Model, context: Context) => {
      captured = context;
      return response;
    });
    const request: CompactionSummaryRequest = {
      operationId: 1,
      reason: 'manual',
      part: 'combined',
      route: {
        providerId: model.provider,
        modelId: model.id,
        api: model.api,
        contextWindow: model.contextWindow,
        maxOutputTokens: 128,
        thinkingLevel: 'off',
      },
      settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
      instructions: 'Focus on the unresolved interface.',
      details: { readFiles: ['src/read.ts'], modifiedFiles: ['src/write.ts'] },
    };
    const summarize = createSummarizer(createModels(), model, 10_000, invoke);
    const result = await summarize(messages, undefined, undefined, request);
    expect(result).toMatchObject({
      text: 'focused checkpoint',
      usage: { tokens: { input: 12, output: 3 } },
    });
    expect(invoke.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 128 });
    const prompt = JSON.stringify(captured?.messages);
    expect(prompt).toContain('Focus on the unresolved interface.');
    expect(prompt).toContain('src/read.ts');
    expect(prompt).toContain('src/write.ts');
  });
});
