import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { EnvAuthProvider, PROVIDER_API_KEY_ENV } from '../src/index';
import {
  type MiaoAgentEvent,
  type MiaoAgentSession,
  type MiaoModelConfig,
  type MiaoSettings,
} from '../src/foundation/contracts/index';
import { defaultSettings } from '../src/foundation/contracts/settings';
import { effectiveCatalogFromTemplates } from '../test/fixtures/model-catalog';
import { loadLocalEnv } from './load-env';

loadLocalEnv();

const DEFAULT_PROVIDER = 'openrouter';
const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash';
const DEFAULT_WORKSPACE = 'miao-cli-workspace';

function headlessScope(): string {
  return process.env.MIAO_AGENT_CLI_SCOPE?.trim() || path.join(tmpdir(), 'miao-agent-cli-scope');
}

function configuredModel(): MiaoModelConfig {
  return {
    providerId: process.env.MIAO_AGENT_PROVIDER?.trim() || DEFAULT_PROVIDER,
    modelId: process.env.MIAO_AGENT_MODEL?.trim() || DEFAULT_MODEL,
    thinkingLevel: 'off',
  };
}

function help(): void {
  console.log(`Miao terminal chat (no Electron window)

Commands:
  :tools    List the exact tools loaded into this Agent session
  :help     Show this help
  :quit     Exit

List the exact headless Miao tool registry without starting a provider:
  bun run agent:chat -- --tools

Live chat reads provider credentials from the process environment or .env.local.
Provider/model overrides: MIAO_AGENT_PROVIDER, MIAO_AGENT_MODEL.
Workspace scope: MIAO_AGENT_CLI_SCOPE. File tools are off in this headless profile.
`);
}

interface CliSession {
  runtime: AgentRuntime;
  session: MiaoAgentSession;
  fileAccess: MiaoSettings['fileAccess'];
  model: MiaoModelConfig;
  tools: string[];
}

async function createCliSession(options: { faux: boolean }): Promise<CliSession> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // This CLI is an explicit developer path: use credentials provided through
    // the environment rather than Electron's encrypted desktop credential store.
    MIAO_AGENT_LEGACY_ENV: '1',
  };
  const model = options.faux
    ? { providerId: 'faux', modelId: 'faux-1', thinkingLevel: 'off' as const }
    : configuredModel();
  const auth = new EnvAuthProvider(env);
  if (!options.faux && !auth.getApiKey(model.providerId)) {
    const keyName =
      PROVIDER_API_KEY_ENV[model.providerId] ?? `${model.providerId.toUpperCase()}_API_KEY`;
    throw new Error(
      `No ${keyName} is configured. Add it to .env.local or the shell environment for live CLI chat.`,
    );
  }

  const fileAccess: MiaoSettings['fileAccess'] = 'off';
  const scopeRoot = headlessScope();
  const modelCatalog =
    !options.faux && model.providerId === DEFAULT_PROVIDER && model.modelId === DEFAULT_MODEL
      ? effectiveCatalogFromTemplates()
      : undefined;
  const runtime = new AgentRuntime({
    env,
    faux: options.faux,
    includeTestTools: false,
    authProvider: auth,
    ...(modelCatalog ? { modelCatalog } : {}),
    ...(!options.faux ? { defaultModel: model } : {}),
  });

  const settings = defaultSettings(scopeRoot);
  settings.fileAccess = fileAccess;
  await runtime.execute('apply-settings', { settings });
  const session = (await runtime.execute('create-session', {
    workspaceId: DEFAULT_WORKSPACE,
    model,
    title: 'Terminal verification',
  })) as MiaoAgentSession;

  const actualTools = runtime.manager.getAgent(session.id).getToolNames();
  const reportedTools = runtime.health().tools;
  if (JSON.stringify(actualTools) !== JSON.stringify(reportedTools)) {
    await runtime.dispose();
    throw new Error('Runtime health tool inventory does not match the tools Miao received.');
  }
  return { runtime, session, fileAccess, model, tools: actualTools };
}

function subscribeConsole(runtime: AgentRuntime, sessionId: string): () => void {
  return runtime.events.subscribe((event: MiaoAgentEvent) => {
    if (event.sessionId !== sessionId) return;
    if (event.type === 'text-delta') process.stdout.write(event.delta);
    else if (event.type === 'tool-started') process.stdout.write(`\n[tool] ${event.toolName}\n`);
    else if (event.type === 'tool-completed') process.stdout.write(`[done] ${event.toolName}\n`);
    else if (event.type === 'tool-failed')
      process.stdout.write(`[tool error] ${event.toolName}: ${event.error.message}\n`);
    else if (event.type === 'message-completed' && event.role === 'assistant')
      process.stdout.write('\n');
  });
}

async function printToolInventory(): Promise<void> {
  const { runtime, session, tools } = await createCliSession({ faux: true });
  try {
    console.log(`Miao Agent session ${session.id} received ${tools.length} tools:`);
    for (const name of tools) console.log(`  ${name}`);
  } finally {
    await runtime.dispose();
  }
}

async function runChat(): Promise<void> {
  const { runtime, session, fileAccess, model, tools } = await createCliSession({ faux: false });
  const unsubscribe = subscribeConsole(runtime, session.id);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log(`Miao terminal chat · ${model.providerId}/${model.modelId}`);
  console.log(`Tools available to Miao: ${tools.length} · file access: ${fileAccess}`);
  console.log(
    'The Browser Runtime is not attached and file tools are off in CLI mode. Use :tools, :help, or :quit.',
  );

  try {
    for (;;) {
      const line = (await rl.question('You> ')).trim();
      if (!line) continue;
      if (line === ':quit' || line === ':q' || line === '/exit') break;
      if (line === ':help') {
        help();
        continue;
      }
      if (line === ':tools') {
        console.log(
          `\nTools available to this Miao session (${tools.length}):\n${tools.map((name) => `  ${name}`).join('\n')}\n`,
        );
        continue;
      }
      await runtime.execute('prompt', { sessionId: session.id, text: line });
      await runtime.manager.getAgent(session.id).waitForIdle();
    }
  } finally {
    rl.close();
    unsubscribe();
    await runtime.dispose();
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    help();
    return;
  }
  if (args.includes('--tools')) {
    await printToolInventory();
    return;
  }
  await runChat();
}

main().catch((error) => {
  console.error(`CLI failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
