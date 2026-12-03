/**
 * DeepSeek streaming smoke test (OpenRouter chat completions).
 *
 * Streams a response through the native model stack and reports reasoning
 * tokens from the final chunk's usage.
 *
 * Usage: bun run smoke:deepseek
 */
import { EnvAuthProvider } from '../src/index';
import { createChatClient, type ChatClient } from '../src/foundation/model/chat';
import { createModelStack } from '../src/runtime/model-stack';
import { effectiveCatalogFromTemplates } from '../test/fixtures/model-catalog';
import { loadLocalEnv } from './load-env';

loadLocalEnv();

const requireLive =
  process.argv.includes('--require-live') || process.env.MIAO_AGENT_LIVE_REQUIRED === '1';

/**
 * The only model this smoke may use.
 *
 * There is deliberately no fallback: the Miao model library carries exactly
 * two models, and silently retrying against some other (more expensive, or
 * long-dropped) upstream model is exactly the failure this smoke exists to
 * prevent.
 */
const PRIMARY_MODEL = process.env.MIAO_DEEPSEEK_MODEL ?? 'deepseek/deepseek-v4.1-flash';

async function stream(model: string, chat: ChatClient, reasoning = false) {
  const startedAt = Date.now();
  let firstDeltaAt: number | null = null;
  let deltas = 0;

  const result = await chat.streamChat({
    model,
    reasoning,
    messages: [
      {
        role: 'user',
        content: "How many r's are in the word 'strawberry'?",
      },
    ],
    onDelta: (delta) => {
      firstDeltaAt ??= Date.now() - startedAt;
      deltas += 1;
      if (delta.content) process.stdout.write(delta.content);
    },
  });

  return {
    result,
    ttft: firstDeltaAt ?? Date.now() - startedAt,
    deltas,
    totalMs: Date.now() - startedAt,
  };
}

async function main(): Promise<void> {
  const auth = new EnvAuthProvider(process.env);

  if (!auth.getApiKey('openrouter')) {
    const message = 'No OPENROUTER_API_KEY configured';
    if (requireLive) {
      console.error(`FAIL: ${message}`);
      process.exit(1);
    }
    console.log(`SKIP: ${message}`);
    return;
  }

  const stack = createModelStack({
    env: process.env,
    now: Date.now,
    faux: false,
    authProvider: auth,
    modelCatalog: effectiveCatalogFromTemplates(),
    enrich: () => ({}),
    emit: () => {},
  });
  const chat = createChatClient({ system: stack.modelSystem, providerId: 'openrouter' });
  const model = PRIMARY_MODEL;

  // Default path: thinking off, matching the rest of Miao.
  const outcome = await stream(model, chat, false);

  process.stdout.write('\n');
  console.log(`Model: ${model}`);
  console.log('Reasoning requested: false (the default)');
  console.log(`TTFT: ${outcome.ttft}ms`);
  console.log(`Total: ${outcome.totalMs}ms`);
  console.log(`Deltas: ${outcome.deltas}`);
  console.log(
    `Tokens: prompt=${outcome.result.usage?.promptTokens ?? 0} completion=${
      outcome.result.usage?.completionTokens ?? 0
    } total=${outcome.result.usage?.totalTokens ?? 0}`,
  );
  console.log(`Reasoning tokens: ${outcome.result.usage?.reasoningTokens ?? 0}`);

  if (outcome.result.errorMessage) {
    console.error(`FAIL: ${outcome.result.errorMessage}`);
    process.exit(1);
  }
  if (!outcome.result.text.trim()) {
    console.error('FAIL: model returned no text');
    process.exit(1);
  }
  // Thinking must be off unless a caller asks for it.
  if ((outcome.result.usage?.reasoningTokens ?? 0) > 0) {
    console.error(
      `FAIL: expected no reasoning tokens with reasoning disabled, got ${outcome.result.usage?.reasoningTokens}`,
    );
    process.exit(1);
  }
  if (outcome.result.reasoning.length > 0) {
    console.error('FAIL: the provider streamed reasoning while reasoning was disabled');
    process.exit(1);
  }
  console.log('PASS');
}

main().catch((error) => {
  console.error('FAIL:', error);
  process.exit(1);
});
