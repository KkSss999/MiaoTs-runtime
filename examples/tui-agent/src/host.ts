/**
 * Host side of the example: assembles MiaoTs through its public service boundary
 * (`createAgentApplication` + `AgentServiceClient`) and exposes session, model and turn
 * operations to the UI. Nothing here imports MiaoTs internals or draws anything.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AgentServiceClient,
  createAgentApplication,
  openAgentDatabase,
  type AgentApplication,
  type AgentProviderConfig,
  type EffectiveModelConfig,
} from '@miao/agent';
import { createInProcessAgentTransport } from '@miao/agent/client';
import {
  createNodeSkillFilesystemProvider,
  renderSkillCatalog,
  selectSkills,
} from '@miao/agent/skills';
import {
  DEEPSEEK,
  balance,
  knownThinkingLevels,
  listModels,
  type Balance,
} from './providers/deepseek.ts';
import {
  FAUX_MODEL,
  specOf,
  type ModelSpec,
  type ProviderEntry,
  type Store,
  type ThinkingLevel,
} from './store.ts';

export type Access = 'read' | 'read-write';

export type HostEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'tool-start'; id: string; name: string; args: unknown }
  | { type: 'tool-end'; id: string; name: string; ok: boolean; detail: string; ms: number }
  /** One assistant reply. `input` excludes cache hits; `cacheRead` is the cache-hit count. */
  | { type: 'usage'; input: number; output: number; cacheRead: number; cacheWrite: number }
  | { type: 'turn-start' }
  | { type: 'turn-end'; status: string; message: string | null };

export interface SessionInfo {
  sessionId: string;
  title: string | null;
  model: string;
  updatedAt: number;
  running: boolean;
  /** First user message, shown when the session has no title. */
  preview: string | null;
  messages: number;
}

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export type Thinking = 'off' | ThinkingLevel;

export interface ContextFile {
  path: string;
  status: string;
  tokens: number | null;
}

/** The transcript message shapes this example displays. */
export type HistoryItem =
  | { role: 'user' | 'assistant' | 'thinking'; text: string }
  | { role: 'tool'; name: string; args: unknown; ok: boolean | null; output: string };

/** Text parts of a tool result, for a short preview. Other content kinds are counted, not shown. */
export function resultText(result: unknown): string {
  if (typeof result === 'string') return result;
  const outer = (result ?? {}) as Record<string, unknown>;
  // Native File/Exec results carry their payload under `value`.
  const record = (outer.value && typeof outer.value === 'object' ? outer.value : outer) as Record<
    string,
    unknown
  >;
  for (const key of ['text', 'output', 'stdout', 'content'])
    if (typeof record[key] === 'string') return record[key];
  const content = record.content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: { type?: string; text?: string }) =>
      part?.type === 'text' ? (part.text ?? '') : `[${part?.type ?? 'content'}]`,
    )
    .join('\n');
}

function userText(content: string | readonly { type: string; text?: string }[]): string {
  return typeof content === 'string'
    ? content
    : content.map((part) => (part.type === 'text' ? (part.text ?? '') : '[image]')).join('');
}

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const WORKSPACE_ID = 'tui-example';
const ref = (m: ModelRef) => `${m.providerId}/${m.modelId}`;

function catalogEntry(
  providerId: string,
  spec: ModelSpec,
  api: EffectiveModelConfig['api'],
): EffectiveModelConfig {
  return {
    providerId,
    modelId: spec.id,
    displayName: spec.name,
    api,
    contextWindow: spec.contextWindow,
    maxOutputTokens: spec.maxOutputTokens,
    input: [...spec.input],
    output: ['text'],
    capabilities: spec.input.includes('image') ? ['chat', 'tools', 'vision'] : ['chat', 'tools'],
    reasoning: spec.reasoning,
    thinking: 'off',
    pricePerMillion: { input: spec.price.input, output: spec.price.output },
    enabled: true,
    overridden: false,
  };
}

const FAUX_SPEC: ModelSpec = {
  id: FAUX_MODEL.modelId,
  name: 'Scripted (offline)',
  contextWindow: 128_000,
  maxOutputTokens: 4096,
  input: ['text'],
  reasoning: false,
  price: { input: 0, output: 0, cacheRead: 0 },
};

/** Nearest directory holding `.git`, so AGENTS.md discovery stops at the repository root. */
function repositoryRoot(start: string): string {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

export class Host {
  private unsubscribe: (() => void) | undefined;
  private activeTaskId: string | null = null;
  private current!: { agentId: string; sessionId: string };

  private constructor(
    private readonly store: Store,
    private readonly client: AgentServiceClient,
    private readonly app: AgentApplication,
    private readonly closeDb: () => void,
    private readonly onEvent: (event: HostEvent) => void,
    readonly root: string,
    private readonly accessRef: { value: Access },
  ) {}

  static async open(
    store: Store,
    root: string,
    onEvent: (event: HostEvent) => void,
  ): Promise<Host> {
    const opened = openAgentDatabase({
      path: store.path('agent.sqlite'),
      storageKey: store.storageKey(),
    });
    const accessRef = { value: store.settings.access ?? ('read-write' as Access) };
    // Skill roots are chosen here, by the Host. Running the TUI in a directory is the user's
    // decision to trust that project, so its `.agents/skills` is included.
    const skillRoots = [
      { id: 'project', path: join(root, '.agents', 'skills') },
      { id: 'miao-user', path: join(store.dir, 'skills') },
      { id: 'agents-user', path: join(homedir(), '.agents', 'skills') },
    ]
      .filter((r) => existsSync(r.path))
      .map((r) => ({ ...r, scope: 'host' as const }));
    const app = createAgentApplication({
      persistence: opened.persistence,
      providers: Host.providerConfigs(store),
      runtime: {
        faux: true,
        modelCatalog: Host.catalog(store),
        env: { MIAO_AGENT_LEGACY_ENV: '0' },
        retry: { maxRetries: 1 },
        // AGENTS.md: project rules from the repository root down to the working directory,
        // then the user's own file. Both are pinned per Task by MiaoTs context discovery.
        context: {
          discovery: {
            roots: [
              { id: 'project', scope: 'host', path: root },
              { id: 'user', scope: 'host', path: store.dir },
            ],
            sources: [
              {
                id: 'project-agents',
                description: 'Project instructions',
                rootIds: ['project'],
                names: ['AGENTS.md', 'CLAUDE.md'],
                discovery: 'parents',
                boundary: repositoryRoot(root),
                assembly: 'instruction',
              },
              {
                id: 'user-agents',
                description: 'User instructions',
                rootIds: ['user'],
                names: ['AGENTS.md'],
                discovery: 'root',
                assembly: 'instruction',
              },
            ],
          },
        },
        ...(skillRoots.length
          ? {
              skillProviders: [createNodeSkillFilesystemProvider({ roots: skillRoots })],
              // MiaoTs' default selection and catalogue: the model sees each skill's name and
              // description and reads the body with file_read when a task matches it.
              harnessAssembly: { selectSkills, renderSkills: renderSkillCatalog },
            }
          : {}),
      },
      // The Host, not the model, grants file authority. `exec` runs with this process's OS
      // permissions: there is no sandbox. Switching access applies to the next acquisition.
      fileExec: {
        authorize: async () => true,
        resolveAcquisition: ({ binding }) => ({
          subject: { binding },
          generation: binding.generation!,
          capability: { id: 'tui-grant', version: 1, generation: binding.generation },
          policy: {
            root,
            access: accessRef.value,
            operations:
              accessRef.value === 'read-write'
                ? ['file_read', 'file_write', 'file_edit', 'exec']
                : ['file_read'],
            // The Node exec adapter cannot enforce network denial, so it is not claimed.
            network: 'allow',
            timeoutMs: 30_000,
          },
        }),
      },
    });
    const client = new AgentServiceClient(createInProcessAgentTransport(app.service));
    const host = new Host(store, client, app, () => opened.close(), onEvent, root, accessRef);
    try {
      await client.command('service.start', {}, randomUUID());
      await host.restoreOrCreateSession();
    } catch (error) {
      await host.close();
      throw error;
    }
    return host;
  }

  // ---- provider and model catalog ------------------------------------------------------------

  private static providerConfigs(store: Store): AgentProviderConfig[] {
    return store.settings.providers.map((p) => ({
      id: p.id,
      name: p.id,
      baseUrl: p.baseUrl,
      apiFormat: p.api,
      enabled: true,
      apiKey: store.apiKey(p),
    }));
  }

  private static catalog(store: Store): EffectiveModelConfig[] {
    return [
      catalogEntry(FAUX_MODEL.providerId, FAUX_SPEC, 'faux' as never),
      ...store.settings.providers.flatMap((p) =>
        p.models.map((m) => catalogEntry(p.id, specOf(m), p.api)),
      ),
    ];
  }

  private refreshCatalog(): void {
    this.app.updateModelCatalog(Host.providerConfigs(this.store), Host.catalog(this.store));
  }

  models(): (ModelRef & { spec: ModelSpec })[] {
    return [
      { ...FAUX_MODEL, spec: FAUX_SPEC },
      ...this.store.settings.providers.flatMap((p) =>
        p.models.map((m) => ({ providerId: p.id, modelId: specOf(m).id, spec: specOf(m) })),
      ),
    ];
  }

  spec(model: ModelRef): ModelSpec | undefined {
    return this.models().find(
      (m) => m.providerId === model.providerId && m.modelId === model.modelId,
    )?.spec;
  }

  /** Adds or extends a custom provider. Returns a warning when its key variable is unset. */
  addModel(
    entry: Omit<ProviderEntry, 'models' | 'apiKeyEnv'> & { apiKeyEnv: string; model: string },
  ): string | null {
    const existing = this.store.provider(entry.id);
    const models = [
      ...(existing?.models ?? []).filter((m) => specOf(m).id !== entry.model),
      entry.model,
    ];
    this.store.upsertProvider({
      id: entry.id,
      baseUrl: entry.baseUrl,
      api: entry.api,
      apiKeyEnv: entry.apiKeyEnv,
      models,
    });
    this.refreshCatalog();
    return this.store.apiKey(this.store.provider(entry.id)!)
      ? null
      : `${entry.apiKeyEnv} is not set in this environment.`;
  }

  /** Verifies the key against DeepSeek, stores it, and registers every model it can use. */
  async connectDeepSeek(apiKey: string): Promise<{ models: ModelSpec[]; balance: Balance | null }> {
    const models = await listModels(apiKey);
    this.store.setApiKey(DEEPSEEK.id, apiKey);
    this.store.upsertProvider({
      id: DEEPSEEK.id,
      baseUrl: DEEPSEEK.baseUrl,
      api: DEEPSEEK.api,
      apiKeyEnv: DEEPSEEK.keyEnv,
      models,
    });
    this.refreshCatalog();
    return { models, balance: await this.balance().catch(() => null) };
  }

  /** DeepSeek is the only provider with a balance endpoint here. */
  async balance(): Promise<Balance | null> {
    const provider = this.store.provider(DEEPSEEK.id);
    const key = provider && this.store.apiKey(provider);
    return key ? balance(key) : null;
  }

  /** The DeepSeek key from the environment, offered as the /connect default. */
  deepSeekKeyFromEnv(): string | undefined {
    return process.env[DEEPSEEK.keyEnv];
  }

  async currentModel(): Promise<ModelRef & { thinkingLevel: Thinking }> {
    const session = await this.client.query(
      'session.get',
      { target: this.reference() },
      randomUUID(),
    );
    const m = session?.model;
    return m
      ? {
          providerId: m.providerId,
          modelId: m.modelId,
          thinkingLevel: (m.thinkingLevel ?? 'off') as Thinking,
        }
      : { ...FAUX_MODEL, thinkingLevel: 'off' };
  }

  /** Levels this model accepts besides `off`; empty when it cannot think. */
  thinkingLevels(model: ModelRef): ThinkingLevel[] {
    const spec = this.spec(model);
    if (!spec) return [];
    const fallback =
      model.providerId === DEEPSEEK.id ? knownThinkingLevels(model.modelId) : undefined;
    return spec.thinkingLevels ?? fallback ?? [];
  }

  /** Selects a model and thinking level for this session. An unsupported level becomes `off`. */
  async selectModel(model: ModelRef, thinking: Thinking = 'off'): Promise<Thinking> {
    const level: Thinking =
      thinking !== 'off' && this.thinkingLevels(model).includes(thinking) ? thinking : 'off';
    const session = await this.client.query(
      'session.get',
      { target: this.reference() },
      randomUUID(),
    );
    if (!session) throw new Error('The session no longer exists.');
    await this.client.command(
      'session.model.select',
      {
        target: this.reference(),
        expectedRevision: session.revision,
        model: { ...model, thinkingLevel: level },
      },
      randomUUID(),
    );
    this.store.settings.model = { ...model, thinkingLevel: level };
    this.store.save();
    return level;
  }

  // ---- sessions ------------------------------------------------------------------------------

  private reference() {
    return {
      workspaceId: WORKSPACE_ID,
      agentId: this.current.agentId,
      sessionId: this.current.sessionId,
    };
  }

  get sessionId(): string {
    return this.current.sessionId;
  }

  private async restoreOrCreateSession(): Promise<void> {
    const { agentId, sessionId } = this.store.settings;
    if (agentId && sessionId) {
      const found = await this.client.query(
        'session.get',
        { target: { workspaceId: WORKSPACE_ID, agentId, sessionId } },
        randomUUID(),
      );
      if (found) return void this.bind({ agentId, sessionId });
    }
    await this.newSession();
  }

  async newSession(title?: string): Promise<void> {
    let agentId = this.store.settings.agentId;
    if (!agentId) {
      const { identity } = await this.client.command(
        'identity.create',
        { workspaceId: WORKSPACE_ID, parentAgentId: null, name: 'TUI Agent' },
        randomUUID(),
      );
      agentId = identity.agentId;
    }
    const { thinkingLevel = 'off', ...model } = this.store.settings.model ?? {
      ...FAUX_MODEL,
    };
    const { session } = await this.client.command(
      'session.create',
      {
        workspaceId: WORKSPACE_ID,
        agentId,
        ...(title ? { title } : {}),
        model: { ...model, thinkingLevel },
      },
      randomUUID(),
    );
    this.bind({ agentId, sessionId: session.sessionId });
  }

  private bind(next: { agentId: string; sessionId: string }): void {
    this.unsubscribe?.();
    this.current = next;
    this.activeTaskId = null;
    this.store.settings.agentId = next.agentId;
    this.store.settings.sessionId = next.sessionId;
    this.store.save();
    this.unsubscribe = this.client.subscribe((event) => this.dispatch(event), {
      workspaceId: WORKSPACE_ID,
      agentId: next.agentId,
      sessionId: next.sessionId,
      onError: (error) =>
        this.onEvent({ type: 'turn-end', status: 'failed', message: error.message }),
    });
  }

  async sessions(): Promise<SessionInfo[]> {
    const page = await this.client.query(
      'session.list',
      { workspaceId: WORKSPACE_ID, agentId: this.current.agentId, limit: 50 },
      randomUUID(),
    );
    const sorted = [...page.items].sort((a, b) => b.updatedAt - a.updatedAt);
    return Promise.all(
      sorted.map(async (s) => {
        const head = await this.client.query(
          'session.transcript',
          {
            target: { workspaceId: s.workspaceId, agentId: s.agentId, sessionId: s.sessionId },
            from: 0,
            limit: 4,
            includeToolResultContent: false,
          },
          randomUUID(),
        );
        const first = head.messages.find((m) => m.role === 'user');
        return {
          sessionId: s.sessionId,
          title: s.title,
          model: ref(s.model),
          updatedAt: s.updatedAt,
          running: s.running,
          preview: first && 'content' in first ? userText(first.content as never) : null,
          messages: head.total,
        };
      }),
    );
  }

  /** Switches the active session and returns its history for display. */
  async resume(sessionId: string): Promise<HistoryItem[]> {
    this.bind({ agentId: this.current.agentId, sessionId });
    return this.history();
  }

  async history(): Promise<HistoryItem[]> {
    const snapshot = await this.client.query(
      'session.transcript',
      { target: this.reference(), limit: 200 },
      randomUUID(),
    );
    const items: HistoryItem[] = [];
    const calls = new Map<string, Extract<HistoryItem, { role: 'tool' }>>();
    for (const m of snapshot.messages) {
      if (m.role === 'user') items.push({ role: 'user', text: userText(m.content) });
      else if (m.role === 'assistant') {
        for (const part of m.content) {
          if (part.type === 'text' && part.text) items.push({ role: 'assistant', text: part.text });
          else if (part.type === 'thinking' && part.thinking.trim())
            items.push({ role: 'thinking', text: part.thinking });
          else if (part.type === 'toolCall') {
            const item = {
              role: 'tool' as const,
              name: part.name,
              args: part.arguments,
              ok: null,
              output: '',
            };
            calls.set(part.id, item);
            items.push(item);
          }
        }
      } else if (m.role === 'toolResult') {
        const call = calls.get(m.toolCallId);
        if (call) {
          call.ok = !m.isError;
          call.output = resultText(m);
        }
      }
    }
    return items;
  }

  // ---- turns ---------------------------------------------------------------------------------

  private dispatch(event: Parameters<Parameters<AgentServiceClient['subscribe']>[0]>[0]): void {
    const emit = this.onEvent;
    if (event.name === 'activity.event') {
      const e = event.payload.event;
      if (e.type === 'text-delta') emit({ type: 'text', delta: e.delta });
      else if (e.type === 'thinking-delta') emit({ type: 'thinking', delta: e.delta });
      else if (e.type === 'tool-started')
        emit({ type: 'tool-start', id: e.toolCallId, name: e.toolName, args: e.args });
      else if (e.type === 'tool-completed')
        emit({
          type: 'tool-end',
          id: e.toolCallId,
          name: e.toolName,
          ok: true,
          detail: resultText(e.result),
          ms: e.durationMs,
        });
      else if (e.type === 'tool-failed')
        emit({
          type: 'tool-end',
          id: e.toolCallId,
          name: e.toolName,
          ok: false,
          detail: e.error.message,
          ms: e.durationMs,
        });
      else if (e.type === 'message-completed' && e.role === 'assistant' && e.usage)
        emit({
          type: 'usage',
          input: e.usage.tokens.input,
          output: e.usage.tokens.output,
          cacheRead: e.usage.tokens.cacheRead,
          cacheWrite: e.usage.tokens.cacheWrite,
        });
    } else if (event.name === 'task.changed') {
      const task = event.payload;
      if (!TERMINAL.has(task.status)) {
        if (this.activeTaskId !== task.taskId) emit({ type: 'turn-start' });
        this.activeTaskId = task.taskId;
      } else if (task.taskId === this.activeTaskId || this.activeTaskId === null) {
        this.activeTaskId = null;
        emit({ type: 'turn-end', status: task.status, message: task.failure?.message ?? null });
      }
    }
  }

  async send(text: string): Promise<void> {
    await this.client.command(
      'input.send',
      { target: this.reference(), text, mode: 'queue' },
      randomUUID(),
    );
  }

  /** Stops the active task. The service reports the real outcome through `turn-end`. */
  async stop(): Promise<boolean> {
    const taskId = this.activeTaskId;
    if (!taskId) return false;
    const page = await this.client.query('task.list', { target: this.reference() }, randomUUID());
    const task = page.items.find((item) => item.taskId === taskId);
    if (!task) return false;
    await this.client.command(
      'task.stop',
      {
        target: {
          ...this.reference(),
          taskId: task.taskId,
          executionId: task.executionId,
          expectedRevision: task.revision,
        },
        reason: 'Stopped from the terminal.',
      },
      randomUUID(),
    );
    return true;
  }

  async compact(): Promise<boolean> {
    const receipt = await this.client.command(
      'context.compact',
      { target: this.reference() },
      randomUUID(),
    );
    return receipt.compaction !== null;
  }

  getAccess(): Access {
    return this.accessRef.value;
  }

  setAccess(access: Access): void {
    this.accessRef.value = access;
    this.store.settings.access = access;
    this.store.save();
  }

  /** Skills MiaoTs discovered for this session; a running Task keeps its pinned copy. */
  async skills(): Promise<{ name: string; description: string }[]> {
    const preview = await this.client.query(
      'skills.refresh',
      { target: this.reference() },
      randomUUID(),
    );
    return preview.skills.map((s) => ({ name: s.name, description: s.description }));
  }

  /** Instruction files (AGENTS.md) MiaoTs would assemble into the next request. */
  async contextFiles(): Promise<ContextFile[]> {
    const inspection = await this.client.query(
      'context.inspect',
      { target: this.reference(), preview: true },
      randomUUID(),
    );
    return (inspection?.contextSources?.files ?? []).map((f) => ({
      path:
        f.rootId === 'user'
          ? join(this.store.dir, f.relativePath)
          : join(this.root, f.relativePath),
      status: f.status,
      tokens: f.estimatedTokens,
    }));
  }

  async close(): Promise<void> {
    this.unsubscribe?.();
    this.client.dispose();
    await this.app.close();
    this.closeDb();
  }
}
