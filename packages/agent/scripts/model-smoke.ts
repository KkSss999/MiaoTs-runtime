/**
 * Native Miao model smoke test.
 *
 * Proves the native model stack works *before* any Miao/Electron integration:
 *   createModels -> register one provider -> create Miao Agent -> prompt -> stream
 *
 * Usage:
 *   bun run model:smoke            # real provider if a key is configured, else skip
 *   bun run model:smoke --require-live   # fail if no provider key is available
 */
import { Agent, type AgentEvent } from '../src/core';
import {
  anthropicProvider,
  createModels,
  moonshotaiProvider,
  openaiProvider,
  openrouterProvider,
} from '../src/model/native/index';
import { effectiveCatalogFromTemplates } from '../test/fixtures/model-catalog';
import { mergeProviderCatalog } from '../src/model/provider-catalog';
import { loadLocalEnv } from './load-env';

loadLocalEnv();

// OpenRouter first: it is the provider the Gate 3 live evidence targets.
const PROVIDERS = [
  { id: 'openrouter', env: 'OPENROUTER_API_KEY', factory: openrouterProvider },
  { id: 'anthropic', env: 'ANTHROPIC_API_KEY', factory: anthropicProvider },
  { id: 'openai', env: 'OPENAI_API_KEY', factory: openaiProvider },
  { id: 'moonshotai', env: 'MOONSHOT_API_KEY', factory: moonshotaiProvider },
] as const;

const requireLive =
  process.argv.includes('--require-live') || process.env.MIAO_AGENT_LIVE_REQUIRED === '1';

/** Cheap, broadly-available defaults per provider (env override wins). */
const DEFAULT_MODELS: Record<string, string> = {
  anthropic: 'claude-3-5-haiku-latest',
  openai: 'gpt-4o-mini',
  openrouter: 'deepseek/deepseek-v4.1-flash',
  moonshotai: 'kimi-k2-turbo-preview',
};

async function main(): Promise<void> {
  const configured = PROVIDERS.filter((provider) => process.env[provider.env]);
  const requested = process.env.MIAO_AGENT_PROVIDER;

  const selected = requested
    ? (configured.find((provider) => provider.id === requested) ??
      PROVIDERS.find((provider) => provider.id === requested))
    : configured[0];

  if (!selected || !process.env[selected.env]) {
    const message = `No provider API key configured (looked for ${PROVIDERS.map((p) => p.env).join(', ')})`;
    if (requireLive) {
      console.error(`FAIL: ${message}`);
      process.exit(1);
    }
    console.log(`SKIP: ${message}`);
    return;
  }

  const models = createModels();
  const baseProvider = selected.factory();
  // OpenRouter models come from Miao's model library, so a model the built-in
  // catalog has never heard of (e.g. deepseek-v4.1-flash) is usable here too.
  models.setProvider(
    selected.id === 'openrouter'
      ? mergeProviderCatalog(baseProvider, effectiveCatalogFromTemplates())
      : baseProvider,
  );

  const modelId =
    process.env.MIAO_AGENT_MODEL ??
    DEFAULT_MODELS[selected.id] ??
    models.getModels(selected.id)[0]?.id;
  if (!modelId) {
    console.error(`FAIL: provider ${selected.id} exposes no models`);
    process.exit(1);
  }
  const model = models.getModel(selected.id, modelId);
  if (!model) {
    console.error(`FAIL: model not found: ${selected.id}/${modelId}`);
    process.exit(1);
  }

  const agent = new Agent({
    initialState: {
      systemPrompt: 'You are a smoke test. Follow instructions exactly.',
      model,
      messages: [],
      tools: [],
    },
    streamFn: models.streamSimple.bind(models),
  });

  const startedAt = Date.now();
  let firstDeltaAt: number | null = null;
  let deltas = 0;
  let text = '';
  let tokens = { input: 0, output: 0, total: 0 };

  agent.subscribe((event: AgentEvent) => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      firstDeltaAt ??= Date.now();
      deltas += 1;
      text += event.assistantMessageEvent.delta;
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const assistant = event.message as {
        usage?: { input: number; output: number; totalTokens: number };
        stopReason?: string;
        errorMessage?: string;
      };
      if (assistant.usage) {
        tokens = {
          input: assistant.usage.input,
          output: assistant.usage.output,
          total: assistant.usage.totalTokens,
        };
      }
      if (assistant.stopReason === 'error') {
        console.error(`Provider error: ${assistant.errorMessage ?? 'unknown error'}`);
      }
    }
  });

  await agent.prompt('Reply with exactly: MIAO_AGENT_OK');
  await agent.waitForIdle();

  const totalMs = Date.now() - startedAt;
  const ttft = firstDeltaAt ? firstDeltaAt - startedAt : totalMs;
  const output = text.trim();

  console.log(`Provider: ${selected.id}`);
  console.log(`Model: ${modelId}`);
  console.log(`TTFT: ${ttft}ms`);
  console.log(`Total: ${totalMs}ms`);
  console.log(`Tokens: input=${tokens.input} output=${tokens.output} total=${tokens.total}`);
  console.log(`Deltas: ${deltas}`);
  console.log(`Output: ${output}`);

  if (!output.includes('MIAO_AGENT_OK')) {
    console.error('FAIL: model did not return MIAO_AGENT_OK');
    process.exit(1);
  }
  console.log('PASS');
}

main().catch((error) => {
  console.error('FAIL:', error);
  process.exit(1);
});
