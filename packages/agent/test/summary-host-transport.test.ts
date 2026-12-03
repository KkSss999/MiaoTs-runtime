import { expect, it, vi } from './vitest-compat';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import type { MiaoAgentSession } from '../src/foundation/contracts';

it('uses the Host transport for summaries and preserves history when that transport fails', async () => {
  let failSummary = true;
  const request = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = String(init?.body);
    const summary = body.includes('Create a concise checkpoint');
    if (summary && failSummary) throw new Error('Host model transport unavailable');
    const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
    return new Response(
      chunk({
        choices: [
          {
            index: 0,
            delta: { content: summary ? 'Saved checkpoint.' : 'Noted.' },
            finish_reason: null,
          },
        ],
      }) +
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
        'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  const runtime = new AgentRuntime({
    includeTestTools: false,
    env: {
      OPENROUTER_API_KEY: 'fixture-key',
      MIAO_AGENT_PROVIDER: 'openrouter',
      MIAO_AGENT_MODEL: 'fixture',
    },
    modelCatalog: [
      {
        providerId: 'openrouter',
        modelId: 'fixture',
        displayName: 'Fixture',
        api: 'openai-completions',
        contextWindow: 128_000,
        maxOutputTokens: 8192,
        input: ['text'],
        output: ['text'],
        capabilities: ['chat'],
        reasoning: false,
        thinking: 'off',
        pricePerMillion: { input: 0, output: 0 },
        enabled: true,
        overridden: false,
      },
    ],
    fetch: request as typeof fetch,
    context: { compaction: { reserveTokens: 512, keepRecentTokens: 64 } },
  });
  try {
    const session = (await runtime.execute('create-session', {
      workspaceId: 'summary-fixture',
    })) as MiaoAgentSession;
    const original = `Retain the source facts: ${'original fact '.repeat(300)}`;
    for (const text of [original, 'Continue from the earlier facts.']) {
      await runtime.execute('prompt', { sessionId: session.id, text });
      await runtime.manager.getAgent(session.id).waitForIdle();
    }
    const failed = await runtime.execute('compact-session', { sessionId: session.id });
    expect(failed).toMatchObject({ outcome: 'failed' });
    expect(
      request.mock.calls.some(([, init]) =>
        String(init?.body).includes('Create a concise checkpoint'),
      ),
    ).toBe(true);
    expect(JSON.stringify(runtime.manager.getAgent(session.id).getMessages())).toContain(original);
    failSummary = false;
    const result = await runtime.execute('compact-session', { sessionId: session.id });
    expect(result).toMatchObject({ outcome: 'compacted' });
    expect(JSON.stringify(runtime.manager.getAgent(session.id).getMessages())).toContain(original);
  } finally {
    await runtime.dispose();
  }
});
