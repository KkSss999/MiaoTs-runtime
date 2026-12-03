/**
 * Usage-metering smoke test.
 *
 * Drives the real Miao AgentRuntime against a real provider and prints the
 * accounting the runtime now tracks: per-turn tokens, cumulative tokens, the
 * context that compaction will watch, and the provider-reported cost.
 *
 * Usage:
 *   bun run usage:smoke            # skip when no provider key is configured
 *   bun run usage:smoke --require-live
 *
 * Env:
 *   MIAO_AGENT_MODEL      provider/model to use
 *   MIAO_AGENT_PROVIDER   provider to select
 */
import { effectiveCatalogFromTemplates } from '../test/fixtures/model-catalog';
import type { MiaoAgentSession, MiaoSessionUsage } from '../src/foundation/contracts/index';
import { AgentRuntime } from '../src/runtime/agent-runtime';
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

function describe(usage: MiaoSessionUsage | undefined): string {
  if (!usage || usage.turns === 0) return '(none)';
  const { tokens, cost } = usage.total;
  const pct = usage.contextWindow
    ? ` (${Math.round((usage.contextTokens / usage.contextWindow) * 100)}%)`
    : '';
  return [
    `turns=${usage.turns}`,
    `context=${usage.contextTokens}${pct}`,
    `window=${usage.contextWindow ?? 'unknown'}`,
    `total.in=${tokens.input}`,
    `total.out=${tokens.output}`,
    `cache=${tokens.cacheRead + tokens.cacheWrite}`,
    tokens.reasoning ? `reasoning=${tokens.reasoning}` : null,
    `cost=$${cost.total.toFixed(6)}`,
  ]
    .filter(Boolean)
    .join('  ');
}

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
  });

  try {
    const session = (await runtime.execute('create-session', {
      workspaceId: 'ws_usage_smoke',
    })) as MiaoAgentSession;

    console.log(`Provider key:  ${configured[0][1]}`);
    console.log(`Model:         ${session.model.providerId}/${session.model.modelId}`);

    const prompts = ['Reply with exactly the four characters: OK1', 'Now reply with exactly: OK2'];

    for (const [index, text] of prompts.entries()) {
      const startedAt = Date.now();
      await runtime.execute('prompt', { sessionId: session.id, text });
      await runtime.manager.getAgent(session.id).waitForIdle();
      const state = (await runtime.execute('get-state', { sessionId: session.id })) as {
        usage?: MiaoSessionUsage;
        status: string;
      };
      console.log(`\nTurn ${index + 1} (${Date.now() - startedAt}ms, status=${state.status})`);
      console.log(
        `  last:  ${describe({ ...state.usage!, total: state.usage!.lastTurn ?? state.usage!.total })}`,
      );
      console.log(`  state: ${describe(state.usage)}`);
    }

    const final = (await runtime.execute('get-state', { sessionId: session.id })) as {
      usage?: MiaoSessionUsage;
    };
    if (!final.usage || final.usage.turns < 2) {
      console.error(`FAIL: expected 2 accounted turns, got ${final.usage?.turns ?? 0}`);
      process.exit(1);
    }
    if (final.usage.total.tokens.output <= 0) {
      console.error('FAIL: provider reported no output tokens');
      process.exit(1);
    }
    if (!final.usage.contextWindow) {
      console.error('FAIL: context window was not recorded');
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
