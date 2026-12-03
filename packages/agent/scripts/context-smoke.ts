/**
 * Context-management smoke test.
 *
 * Drives the real AgentRuntime against a real provider with a deliberately
 * small window so that BOTH layers run:
 *   1. stale-observation elision (no model call)
 *   2. real summarization through the session's own model
 *
 * Layer 2 only applies across turn boundaries, so this is multi-turn. A
 * single-turn browser run has one `user` message and nothing to summarize —
 * elision is what covers that case.
 *
 * Usage:
 *   bun run context:smoke            # skip when no provider key is configured
 *   bun run context:smoke --require-live
 */
import { effectiveCatalogFromTemplates } from '../test/fixtures/model-catalog';
import type {
  MiaoAgentSession,
  MiaoContextState,
  MiaoSessionUsage,
} from '../src/foundation/contracts/index';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { convertToLlm } from '../src/core';
import { loadLocalEnv } from './load-env';

loadLocalEnv();

const requireLive =
  process.argv.includes('--require-live') || process.env.MIAO_AGENT_LIVE_REQUIRED === '1';

const PROVIDER_ENV: Record<string, string> = {
  openrouter: 'OPENROUTER_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  moonshotai: 'MOONSHOT_API_KEY',
};

const WINDOW = Number(process.env.MIAO_CONTEXT_SMOKE_WINDOW ?? 1_200);
const TURNS = Number(process.env.MIAO_CONTEXT_SMOKE_TURNS ?? 8);

/** First turn where the provider's context shrank right after a compaction. */
function firstContextDrop(
  turns: Array<{ tokens: number; compactions: number }>,
): { from: number; to: number } | undefined {
  for (let index = 1; index < turns.length; index += 1) {
    const previous = turns[index - 1]!;
    const current = turns[index]!;
    if (current.compactions > previous.compactions && current.tokens < previous.tokens) {
      return { from: previous.tokens, to: current.tokens };
    }
  }
  return undefined;
}

const PROMPT =
  'Write one dense paragraph (about 150 words) about a distinct topic, and end with a ' +
  'sentence stating the topic in caps. Do not repeat a topic you already used.';

async function main(): Promise<void> {
  const configured = Object.entries(PROVIDER_ENV).filter(([, env]) => process.env[env]);
  if (configured.length === 0) {
    const message = `No provider API key configured (looked for ${Object.values(PROVIDER_ENV).join(', ')})`;
    if (requireLive) {
      console.error(`FAIL: ${message}`);
      process.exit(1);
    }
    console.log(`SKIP: ${message}`);
    return;
  }

  const runtime = new AgentRuntime({
    includeTestTools: false,
    modelCatalog: effectiveCatalogFromTemplates(),
    context: { contextWindow: WINDOW },
  });

  const compactedEvents: number[] = [];
  /** Provider-reported context per turn, and whether a compaction had run. */
  const turnContext: Array<{ tokens: number; compactions: number }> = [];

  try {
    runtime.events.subscribe((event) => {
      if (event.type === 'context-compacted') compactedEvents.push(event.summarizedMessages);
    });

    const session = (await runtime.execute('create-session', {
      workspaceId: 'ws_context_smoke',
    })) as MiaoAgentSession;

    console.log(`Model:  ${session.model.providerId}/${session.model.modelId}`);
    console.log(`Window: ${WINDOW} tokens (forced)`);
    console.log(`Turns:  ${TURNS}\n`);

    for (let turn = 0; turn < TURNS; turn += 1) {
      await runtime.execute('prompt', { sessionId: session.id, text: `${PROMPT} (turn ${turn})` });
      await runtime.manager.getAgent(session.id).waitForIdle();

      const state = (await runtime.execute('get-state', { sessionId: session.id })) as {
        status: string;
        usage?: MiaoSessionUsage;
        context?: MiaoContextState;
      };

      console.log(
        `turn ${turn}: status=${state.status} ` +
          `context(state)=${state.context?.tokensBefore ?? 0}→${state.context?.tokensAfter ?? 0} ` +
          `compactions=${state.context?.compactions ?? 0} ` +
          `elided=${state.context?.elidedObservations ?? 0} ` +
          `providerContext=${state.usage?.contextTokens ?? 0} ` +
          `cost=$${(state.usage?.total.cost.total ?? 0).toFixed(6)}`,
      );

      turnContext.push({
        tokens: state.usage?.contextTokens ?? 0,
        compactions: state.context?.compactions ?? 0,
      });

      if (state.status === 'error') {
        console.error('FAIL: the session errored after compaction');
        process.exit(1);
      }
    }

    const agent = runtime.manager.getAgent(session.id);
    const final = (await runtime.execute('get-state', { sessionId: session.id })) as {
      context?: MiaoContextState;
      usage?: MiaoSessionUsage;
    };

    // The original transcript is untouched by compaction, so this is a
    // sanity check that we project a valid payload rather than proof of
    // summarization. The proof is the provider's own context figure dropping.
    const llm = convertToLlm(agent.getMessages());
    const drop = firstContextDrop(turnContext);

    console.log('\n--- result ---');
    console.log(`compacted events:     ${compactedEvents.length}`);
    console.log(`compactions:          ${final.context?.compactions ?? 0}`);
    console.log(
      `tokens before/after:  ${final.context?.tokensBefore ?? 0} → ${final.context?.tokensAfter ?? 0}`,
    );
    console.log(
      `provider context:     ${final.usage?.contextTokens ?? 0} of ${final.usage?.contextWindow ?? 0}`,
    );
    console.log(`messages in transcript:${llm.length} (compaction never mutates it)`);
    console.log(
      `provider context drop: ${drop ? `${drop.from} → ${drop.to} at the first compaction` : 'none'}`,
    );

    if ((final.context?.compactions ?? 0) < 1) {
      console.error('\nFAIL: expected at least one summarization pass');
      process.exit(1);
    }
    if (compactedEvents.length < 1) {
      console.error('FAIL: no context-compacted event was emitted');
      process.exit(1);
    }
    // Summarization is only proved by the provider seeing a smaller request:
    // the transcript keeps growing, so a drop can only come from the summary.
    if (!drop) {
      console.error('FAIL: the provider-reported context never dropped after a compaction');
      process.exit(1);
    }
    // Compaction must actually shrink what we send, never grow it.
    if ((final.context?.tokensAfter ?? 0) >= (final.context?.tokensBefore ?? 0)) {
      console.error(
        `FAIL: compaction grew the request (${final.context?.tokensBefore} → ${final.context?.tokensAfter})`,
      );
      process.exit(1);
    }
    console.log('\nPASS');
  } finally {
    await runtime.dispose();
  }
}

main().catch((error) => {
  console.error('FAIL:', error);
  process.exit(1);
});
