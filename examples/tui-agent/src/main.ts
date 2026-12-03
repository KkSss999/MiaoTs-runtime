/**
 * Terminal Agent example: pi-tui renders, MiaoTs runs the Agent.
 *
 *   bun run tui [--root <dir>] [--new]        (from the repository root)
 *
 * One entry point. Without a configured model it runs on the built-in scripted `faux/faux-1`
 * model; /model add connects a real provider.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import {
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Loader,
  ProcessTerminal,
  ScrollView,
  TuiAltScreen,
  VStack,
  matchesKey,
  type Component,
  type SlashCommand,
} from '@earendil-works/pi-tui';
import type { ProviderApiFormat } from '@miao/agent';
import { Host, type HistoryItem, type HostEvent, type ModelRef, type Thinking } from './host.ts';
import { DeepSeekError, formatBalance } from './providers/deepseek.ts';
import { API_FORMATS, Store } from './store.ts';
import {
  AssistantMessage,
  Footer,
  Form,
  emptyUsage,
  Notice,
  Picker,
  ThinkingBlock,
  ToolCard,
  UserMessage,
  Welcome,
  formatMs,
  relativeTime,
} from './ui/components.ts';
import { c, editorBorder, selectTheme, spinnerFrames } from './ui/theme.ts';

// ---- arguments -----------------------------------------------------------------------------

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`miao terminal agent

  --root <dir>   Directory the file tools may reach (default: current directory)
  --new          Start a new session instead of resuming the last one

State lives in $MIAO_TUI_HOME (default ~/.miao-tui). Inside the app, type / for commands.`);
  process.exit(0);
}
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  // `bun run --filter` and pipes replace the terminal; the TUI cannot read keys or draw there.
  console.error(
    'miao needs an interactive terminal. Run `bun run tui` from the repository root, or `bun src/main.ts` here.',
  );
  process.exit(1);
}
const rootFlag = argv.indexOf('--root');
const root = resolve(rootFlag >= 0 ? (argv[rootFlag + 1] ?? '.') : '.');
// Provider key variables may live in the repository's .env.local.
const envFile = join(import.meta.dirname, '../../../.env.local');
if (existsSync(envFile)) process.loadEnvFile(envFile);

function shortPath(path: string): string {
  const rel = relative(homedir(), path);
  return rel === '' ? '~' : rel.startsWith('..') ? path : `~${sep}${rel}`;
}

// ---- layout --------------------------------------------------------------------------------
//
// Full screen. The transcript scrolls (wheel, PageUp/PageDown); the dock stays at the bottom.
//
//   chat      messages, tool cards, notices            grows, scrolls, follows the end
//   status    spinner while a task runs                ┐
//   slot      the editor, or a picker/form in its place │ dock, pinned to the bottom
//   footer    HUD bar + place · session · context      ┘

const store = new Store();
const tui = new TuiAltScreen(new ProcessTerminal(), true, undefined, {
  mouse: true,
  wheelScrollLines: 'auto',
  scrollToEndIndicator: () => ` ${c.yellow('▼')} latest `,
});
const chat = new Container();
const status = new Container();
const slot = new Container();
const footer = new Footer();
const editor = new Editor(tui, { borderColor: editorBorder('slate'), selectList: selectTheme });
const transcript = new ScrollView(chat, {
  follow: 'end',
  primary: true,
  overscroll: 'chain',
  scrollbar: 'auto',
  scrollbarTrackStyle: c.faint,
  scrollbarThumbStyle: c.dim,
});
for (const component of [chat, status, slot, footer]) tui.addChild(component);
tui.setLayoutRoot(
  new VStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    {
      component: new VStack([
        { component: status, shrink: 1, minSize: 0 },
        { component: slot, shrink: 1, minSize: 3 },
        { component: footer, shrink: 0, minSize: 2 },
      ]),
      basis: 'auto',
      grow: 0,
      shrink: 1,
      minSize: 1,
    },
  ]),
);
slot.addChild(editor);
tui.setFocus(editor);
footer.place = shortPath(root);

let host!: Host;
let dialog: Component | undefined;
let busy = false;
let spinner: { loader: Loader; timer: ReturnType<typeof setInterval>; started: number } | undefined;
let assistant: AssistantMessage | undefined;
let thinking: ThinkingBlock | undefined;
let sessionLabel = '';
const tools = new Map<string, ToolCard>();

const add = (component: Component) => {
  chat.addChild(component);
  tui.requestRender();
};
const notice = (text: string, tone?: 'info' | 'warning' | 'error') => add(new Notice(text, tone));
const fail = (error: unknown) =>
  notice(error instanceof Error ? error.message : String(error), 'error');

function argsSummary(args: unknown): string {
  if (args && typeof args === 'object') {
    const a = args as Record<string, unknown>;
    const main = a.path ?? a.command ?? a.resource ?? a.file ?? a.query;
    if (typeof main === 'string') return main.length > 70 ? `${main.slice(0, 69)}…` : main;
  }
  const text = JSON.stringify(args) ?? '';
  return text.length > 70 ? `${text.slice(0, 69)}…` : text;
}

function refreshFooter(): void {
  footer.session = sessionLabel;
  footer.access = host?.getAccess() ?? 'read';
  footer.busy = busy;
  tui.requestRender();
}

function setBusy(next: boolean): void {
  if (next === busy) return;
  busy = next;
  if (next) {
    const started = Date.now();
    const loader = new Loader(tui, c.yellow, c.muted, 'Working', {
      frames: spinnerFrames,
      intervalMs: 120,
    });
    const timer = setInterval(
      () =>
        loader.setMessage(`Working ${c.dim(`${formatMs(Date.now() - started)} · esc to stop`)}`),
      250,
    );
    status.addChild(loader);
    loader.start();
    spinner = { loader, timer, started };
  } else if (spinner) {
    clearInterval(spinner.timer);
    spinner.loader.stop();
    status.removeChild(spinner.loader);
    spinner = undefined;
  }
  editor.borderColor = editorBorder(next ? 'yellow' : 'slate');
  refreshFooter();
}

function endBlocks(): void {
  assistant = undefined;
  thinking = undefined;
}

function showHistory(items: HistoryItem[]): void {
  chat.clear();
  endBlocks();
  tools.clear();
  for (const item of items) {
    if (item.role === 'tool') {
      const card = new ToolCard(item.name, argsSummary(item.args));
      card.set(item.ok === null ? 'pending' : item.ok ? 'success' : 'error', item.output);
      chat.addChild(card);
    } else if (item.role === 'thinking') chat.addChild(new ThinkingBlock(item.text));
    else if (item.role === 'user') chat.addChild(new UserMessage(item.text));
    else chat.addChild(new AssistantMessage(item.text));
  }
  if (items.length === 0) chat.addChild(new Welcome(welcomeTagline(), welcomeInfo));
  tui.requestRender();
}

let welcomeInfo: string[] = [];

function welcomeTagline(): string {
  return footer.model.startsWith('faux/')
    ? 'Scripted offline model. Type /connect and paste a DeepSeek API key to start working.'
    : '';
}

/** Loaded AGENTS.md files and skills, as MiaoTs reports them for the next request. */
async function loadContextInfo(): Promise<void> {
  const [files, skills] = await Promise.all([
    host.contextFiles().catch(() => []),
    host.skills().catch(() => []),
  ]);
  const included = files.filter((f) => f.status === 'included' || f.status === 'truncated');
  welcomeInfo = [
    included.length
      ? `context  ${included.map((f) => shortPath(f.path)).join(', ')}`
      : 'context  no AGENTS.md found',
    skills.length ? `skills   ${skills.map((s) => s.name).join(', ')}` : 'skills   none',
  ];
  footer.context = [
    included.length ? `AGENTS.md×${included.length}` : '',
    skills.length ? `skills×${skills.length}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

let balanceTimer: ReturnType<typeof setTimeout> | undefined;
/** Re-reads the DeepSeek balance shortly after activity; failures leave the last value. */
function refreshBalance(delayMs = 0): void {
  clearTimeout(balanceTimer);
  balanceTimer = setTimeout(() => {
    host
      .balance()
      .then((b) => {
        footer.balance = b ? formatBalance(b) : '';
        tui.requestRender();
      })
      .catch(() => undefined);
  }, delayMs);
}

function onHostEvent(event: HostEvent): void {
  switch (event.type) {
    case 'text':
      thinking = undefined;
      if (!assistant) add((assistant = new AssistantMessage()));
      assistant.append(event.delta);
      break;
    case 'thinking':
      if (!thinking) add((thinking = new ThinkingBlock()));
      thinking.append(event.delta);
      break;
    case 'tool-start': {
      endBlocks();
      const card = new ToolCard(event.name, argsSummary(event.args));
      tools.set(event.id, card);
      add(card);
      break;
    }
    case 'tool-end':
      tools.get(event.id)?.set(event.ok ? 'success' : 'error', event.detail, event.ms);
      break;
    case 'usage': {
      const u = footer.usage;
      u.input += event.input;
      u.output += event.output;
      u.cacheRead += event.cacheRead;
      u.cacheWrite += event.cacheWrite;
      const prompt = event.input + event.cacheRead + event.cacheWrite;
      u.lastHitRate = prompt > 0 ? (event.cacheRead / prompt) * 100 : null;
      // DeepSeek bills cache misses at the input price and cache hits at the cache price.
      const price = currentSpec()?.price;
      if (price)
        u.cost +=
          ((event.input + event.cacheWrite) * price.input +
            event.cacheRead * price.cacheRead +
            event.output * price.output) /
          1_000_000;
      break;
    }
    case 'turn-start':
      setBusy(true);
      break;
    case 'turn-end':
      endBlocks();
      tools.clear();
      if (event.status === 'cancelled' || event.status === 'interrupted') notice('Stopped.');
      else if (event.status !== 'succeeded')
        notice(`Task ${event.status}${event.message ? `: ${event.message}` : ''}`, 'error');
      setBusy(false);
      refreshBalance(1500);
      break;
  }
  tui.requestRender();
}

function currentSpec() {
  const [providerId = '', ...rest] = footer.model.split('/');
  return host?.spec({ providerId, modelId: rest.join('/') });
}

// ---- dialogs: they take the editor's place, like pi's selectors ------------------------------

function openDialog(component: Component): void {
  dialog = component;
  slot.clear();
  slot.addChild(component);
  tui.setFocus(component);
  tui.requestRender();
}

function closeDialog(): void {
  dialog = undefined;
  slot.clear();
  slot.addChild(editor);
  tui.setFocus(editor);
  tui.requestRender();
}

function pick(options: Omit<ConstructorParameters<typeof Picker>[0], 'onDone'>) {
  return new Promise<string | null>((done) =>
    openDialog(
      new Picker({
        ...options,
        onDone: (item) => {
          closeDialog();
          done(item?.value ?? null);
        },
      }),
    ),
  );
}

function form(options: Omit<ConstructorParameters<typeof Form>[0], 'onDone'>) {
  return new Promise<Record<string, string> | null>((done) =>
    openDialog(
      new Form({
        ...options,
        onDone: (values) => {
          closeDialog();
          done(values);
        },
      }),
    ),
  );
}

// ---- commands ------------------------------------------------------------------------------

const modelValue = (m: ModelRef) => `${m.providerId}/${m.modelId}`;
const idle = (): boolean => {
  if (busy) notice('A task is running. Press esc to stop it first.', 'warning');
  return !busy;
};

/** Keeps the current thinking level when the new model supports it, otherwise turns it off. */
async function applyModel(model: ModelRef, wanted: Thinking = currentThinking): Promise<void> {
  const level = await host.selectModel(model, wanted);
  footer.model = modelValue(model);
  footer.priced = currentSpec()?.priced !== false;
  setThinkingDisplay(level);
  notice(
    `Model set to ${modelValue(model)}.` +
      (level !== wanted ? ` It does not support thinking level ${wanted}; thinking is off.` : ''),
  );
  refreshFooter();
}

let currentThinking: Thinking = 'off';

function setThinkingDisplay(level: Thinking): void {
  currentThinking = level;
  const [providerId = '', ...rest] = footer.model.split('/');
  footer.thinking = host.thinkingLevels({ providerId, modelId: rest.join('/') }).length
    ? level
    : '';
}

function thinkingChoices(): Thinking[] {
  const [providerId = '', ...rest] = footer.model.split('/');
  return ['off', ...host.thinkingLevels({ providerId, modelId: rest.join('/') })];
}

async function setThinking(level: Thinking): Promise<void> {
  const [providerId = '', ...rest] = footer.model.split('/');
  const applied = await host.selectModel({ providerId, modelId: rest.join('/') }, level);
  setThinkingDisplay(applied);
  refreshFooter();
}

/** shift+tab: next level, wrapping to off. Applies from the next request. */
async function cycleThinking(): Promise<void> {
  const choices = thinkingChoices();
  if (choices.length === 1) return notice(`${footer.model} cannot think.`, 'warning');
  await setThinking(choices[(choices.indexOf(currentThinking) + 1) % choices.length]!);
}

const THINKING_HINT: Record<Thinking, string> = {
  off: 'answer directly, fastest and cheapest',
  minimal: 'barely think',
  low: 'quick reasoning',
  medium: 'balanced',
  high: 'careful reasoning (DeepSeek default)',
  xhigh: 'extra careful',
  max: 'deepest reasoning, slowest',
};

async function chooseThinking(arg?: string): Promise<void> {
  const choices = thinkingChoices();
  if (choices.length === 1) return notice(`${footer.model} cannot think.`, 'warning');
  if (arg) {
    if (!choices.includes(arg as Thinking))
      return notice(`Use one of: ${choices.join(', ')}.`, 'warning');
    return setThinking(arg as Thinking);
  }
  const value = await pick({
    title: 'Thinking',
    selected: currentThinking,
    items: choices.map((level) => ({
      value: level,
      label: `${level === currentThinking ? '● ' : '  '}${level}`,
      description: THINKING_HINT[level],
    })),
  });
  if (value && value !== currentThinking) await setThinking(value as Thinking);
}

/** /connect: paste a DeepSeek key; models, limits and prices are filled in automatically. */
async function connect(): Promise<void> {
  const fromEnv = host.deepSeekKeyFromEnv();
  await new Promise<void>((done) => {
    const dialogForm: Form = new Form({
      title: 'Connect DeepSeek',
      fields: [
        {
          key: 'apiKey',
          label: 'API key',
          secret: true,
          hint: fromEnv
            ? 'Found DEEPSEEK_API_KEY in the environment; press enter to use it.'
            : 'From platform.deepseek.com. Stored in ~/.miao-tui/auth.json (mode 0600).',
          ...(fromEnv ? { initial: fromEnv } : {}),
        },
      ],
      onDone: (values) => {
        if (!values) {
          closeDialog();
          return done();
        }
        dialogForm.busyText = '▘ Checking the key and loading models…';
        tui.requestRender();
        host
          .connectDeepSeek(values.apiKey!)
          .then(async ({ models, balance }) => {
            closeDialog();
            done();
            footer.balance = balance ? formatBalance(balance) : '';
            notice(
              `Connected to DeepSeek. ${models.length} models: ${models.map((m) => m.id).join(', ')}.` +
                (balance ? ` Balance ${formatBalance(balance)}.` : ''),
            );
            const chosen = await pick({
              title: 'Default model',
              selected: models[0] && `deepseek/${models[0].id}`,
              items: models.map((m) => ({
                value: `deepseek/${m.id}`,
                label: m.name,
                description: `${formatContext(m.contextWindow)} ctx · in $${m.price.input} · hit $${m.price.cacheRead} · out $${m.price.output} /M`,
              })),
            });
            const model = chosen ?? (models[0] ? `deepseek/${models[0].id}` : null);
            if (model) await applyModel({ providerId: 'deepseek', modelId: model.slice(9) });
          })
          .catch((error: unknown) => {
            dialogForm.fail(
              'apiKey',
              error instanceof DeepSeekError ? error.message : String(error),
            );
            tui.requestRender();
          });
      },
    });
    openDialog(dialogForm);
  });
  await loadContextInfo();
}

function formatContext(tokens: number): string {
  return tokens >= 1_000_000
    ? `${Math.round(tokens / 1_000_00) / 10}M`
    : `${Math.round(tokens / 1000)}k`;
}

async function chooseModel(): Promise<void> {
  const current = footer.model;
  const value = await pick({
    title: 'Model',
    selected: current,
    items: [
      ...host.models().map((m) => ({
        value: modelValue(m),
        label: `${modelValue(m) === current ? '● ' : '  '}${modelValue(m)}`,
        description:
          m.providerId === 'faux'
            ? 'scripted, offline'
            : `${formatContext(m.spec.contextWindow)} ctx${m.spec.priced === false ? '' : ` · $${m.spec.price.input}/$${m.spec.price.output} per M`}`,
      })),
      { value: '+connect', label: '+ Connect DeepSeek…', description: 'paste an API key' },
      { value: '+add', label: '+ Custom provider…', description: 'any OpenAI or Anthropic API' },
    ],
  });
  if (value === '+connect') return connect();
  if (value === '+add') return addModel();
  const model = host.models().find((m) => modelValue(m) === value);
  if (model && value !== current) await applyModel(model);
}

async function addModel(): Promise<void> {
  const values = await form({
    title: 'Add model',
    fields: [
      {
        key: 'provider',
        label: 'Provider',
        hint: 'A short name, e.g. deepseek',
        initial: 'deepseek',
      },
      { key: 'baseUrl', label: 'Base URL', initial: 'https://api.deepseek.com' },
      { key: 'api', label: 'API format', choices: API_FORMATS, initial: 'openai-completions' },
      {
        key: 'keyEnv',
        label: 'Key variable',
        hint: 'Environment variable that holds the API key. The key itself is never saved.',
        initial: 'DEEPSEEK_API_KEY',
      },
      { key: 'model', label: 'Model id', hint: 'e.g. deepseek-chat', initial: 'deepseek-chat' },
    ],
  });
  if (!values) return;
  const warning = host.addModel({
    id: values.provider!,
    baseUrl: values.baseUrl!,
    api: values.api as ProviderApiFormat,
    apiKeyEnv: values.keyEnv!,
    model: values.model!,
  });
  if (warning) notice(`${warning} Requests to this model will fail until it is set.`, 'warning');
  await applyModel({ providerId: values.provider!, modelId: values.model! });
}

async function chooseSession(): Promise<void> {
  const sessions = await host.sessions();
  const value = await pick({
    title: 'Sessions',
    selected: host.sessionId,
    items: sessions.map((s) => ({
      value: s.sessionId,
      label: `${s.sessionId === host.sessionId ? '● ' : '  '}${s.title ?? s.preview ?? '(empty)'}`,
      description: `${relativeTime(s.updatedAt)} · ${s.messages} msgs · ${s.model}`,
    })),
  });
  if (!value || value === host.sessionId) return;
  const chosen = sessions.find((s) => s.sessionId === value);
  await openSession(() => host.resume(value), chosen?.title ?? chosen?.preview ?? '');
}

async function openSession(load: () => Promise<HistoryItem[]>, label: string): Promise<void> {
  const items = await load();
  const model = await host.currentModel();
  footer.model = modelValue(model);
  setThinkingDisplay(model.thinkingLevel);
  footer.usage = emptyUsage();
  footer.priced = currentSpec()?.priced !== false;
  sessionLabel = label;
  showHistory(items);
  refreshFooter();
}

interface Command extends SlashCommand {
  run(args: string): Promise<void> | void;
}

const commands: Command[] = [
  {
    name: 'connect',
    description: 'Connect DeepSeek with an API key',
    run: async () => {
      if (idle()) await connect();
    },
  },
  {
    name: 'thinking',
    description: 'Thinking level for this session (shift+tab cycles)',
    argumentHint: '[level]',
    getArgumentCompletions: (prefix) =>
      thinkingChoices()
        .filter((level) => level.startsWith(prefix))
        .map((level) => ({ value: level, label: level, description: THINKING_HINT[level] })),
    run: async (args) => {
      if (idle()) await chooseThinking(args || undefined);
    },
  },
  {
    name: 'model',
    description: 'Switch model, or /model add',
    argumentHint: '[add]',
    getArgumentCompletions: (prefix) =>
      'add'.startsWith(prefix)
        ? [{ value: 'add', label: 'add', description: 'Connect a provider' }]
        : [],
    run: async (args) => {
      if (!idle()) return;
      await (args === 'add' ? addModel() : chooseModel());
    },
  },
  {
    name: 'sessions',
    description: 'Browse and resume sessions',
    run: async () => {
      if (idle()) await chooseSession();
    },
  },
  {
    name: 'new',
    description: 'Start a new session',
    run: async () => {
      if (!idle()) return;
      await openSession(async () => (await host.newSession(), []), '');
    },
  },
  {
    name: 'balance',
    description: 'DeepSeek account balance',
    run: async () => {
      const b = await host.balance();
      if (!b) return notice('Not connected. Type /connect first.', 'warning');
      footer.balance = formatBalance(b);
      notice(
        b.items
          .map(
            (i) =>
              `${i.currency}  total ${i.total}  ·  topped up ${i.toppedUp}  ·  granted ${i.granted}`,
          )
          .join('\n') + (b.available ? '' : '\nThe balance is not enough to make requests.'),
        b.available ? 'info' : 'warning',
      );
    },
  },
  {
    name: 'skills',
    description: 'Skills the agent can read',
    run: async () => {
      const skills = await host.skills();
      notice(
        skills.length
          ? skills.map((s) => `${s.name.padEnd(20)} ${s.description}`).join('\n')
          : `No skills. Put SKILL.md folders in ${shortPath(join(root, '.agents/skills'))} or ~/.miao-tui/skills.`,
      );
    },
  },
  {
    name: 'context',
    description: 'AGENTS.md files in the context',
    run: async () => {
      const files = await host.contextFiles();
      notice(
        files.length
          ? files
              .map(
                (f) =>
                  `${f.status.padEnd(9)} ${shortPath(f.path)}${f.tokens ? `  ~${f.tokens} tokens` : ''}`,
              )
              .join('\n')
          : 'No AGENTS.md found between this directory and the repository root.',
      );
    },
  },
  {
    name: 'compact',
    description: 'Summarise older context to free space',
    run: async () => {
      if (!idle()) return;
      notice((await host.compact()) ? 'Context compacted.' : 'Nothing to compact yet.');
    },
  },
  {
    name: 'access',
    description: 'File tools: read-only, or read-write with exec',
    run: async () => {
      const value = await pick({
        title: 'File access',
        selected: host.getAccess(),
        items: [
          { value: 'read', label: 'read-only', description: 'file_read' },
          {
            value: 'read-write',
            label: 'read-write',
            description: 'adds file_write, file_edit, exec · no sandbox',
          },
        ],
      });
      if (!value || value === host.getAccess()) return;
      host.setAccess(value as 'read' | 'read-write');
      notice(
        value === 'read-write'
          ? `Write access on for ${shortPath(root)}. exec runs with your OS permissions; there is no sandbox.`
          : 'Back to read-only.',
        value === 'read-write' ? 'warning' : 'info',
      );
      refreshFooter();
    },
  },
  {
    name: 'clear',
    description: 'Clear the screen; the session keeps its history',
    run: () => {
      chat.clear();
      tui.requestRender(true);
    },
  },
  {
    name: 'help',
    description: 'Commands and keys',
    run: () =>
      add(
        new Notice(
          [
            ...commands.map((cmd) => `/${cmd.name.padEnd(10)} ${cmd.description}`),
            '',
            'enter send · shift+enter or ctrl+j new line · esc stop · ctrl+c quit',
            'ctrl+l model · shift+tab thinking level · ctrl+t fold thinking',
          ].join('\n'),
        ),
      ),
  },
  { name: 'quit', description: 'Exit', run: () => void shutdown() },
];

editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, root));

async function runCommand(line: string): Promise<void> {
  const [name = '', ...rest] = line.slice(1).split(/\s+/);
  const command = commands.find((cmd) => cmd.name === name);
  if (!command) return notice(`Unknown command /${name}. Type /help.`, 'warning');
  try {
    await command.run(rest.join(' ').trim());
  } catch (error) {
    fail(error);
  }
}

// ---- input ---------------------------------------------------------------------------------

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  tui.stop();
  await host?.close().catch(() => undefined);
  process.exit(0);
}

editor.onSubmit = (raw) => {
  const text = raw.trim();
  if (!text) return;
  editor.setText('');
  editor.addToHistory(text);
  if (text.startsWith('/')) return void runCommand(text);
  if (!sessionLabel) {
    sessionLabel = text.split('\n')[0]!.slice(0, 60);
    refreshFooter();
  }
  // Remove the welcome block on the first message.
  if (chat.children.length === 1 && chat.children[0] instanceof Welcome) chat.clear();
  add(new UserMessage(text));
  if (busy) notice('Queued. It runs after the current task.');
  setBusy(true);
  host.send(text).catch((error: unknown) => {
    fail(error);
    setBusy(false);
  });
};

tui.addInputListener((data) => {
  if (matchesKey(data, 'ctrl+c')) {
    void shutdown();
    return { consume: true };
  }
  if (dialog) return undefined; // the open picker or form owns every other key
  if (matchesKey(data, 'ctrl+d') && !editor.getText()) {
    void shutdown();
    return { consume: true };
  }
  if (matchesKey(data, 'shift+tab')) {
    if (idle()) void cycleThinking().catch(fail);
    return { consume: true };
  }
  if (matchesKey(data, 'ctrl+t')) {
    ThinkingBlock.folded = !ThinkingBlock.folded;
    chat.invalidate();
    tui.requestRender(true);
    return { consume: true };
  }
  if (matchesKey(data, 'ctrl+l')) {
    if (idle()) void chooseModel().catch(fail);
    return { consume: true };
  }
  if (matchesKey(data, 'escape') && busy) {
    host.stop().catch(fail);
    return { consume: true };
  }
  return undefined;
});

// ---- start ---------------------------------------------------------------------------------

if (argv.includes('--new')) {
  delete store.settings.sessionId;
  store.save();
}
tui.start();
const boot = new Loader(tui, c.yellow, c.muted, 'Starting the agent service', {
  frames: spinnerFrames,
  intervalMs: 120,
});
status.addChild(boot);
boot.start();
try {
  host = await Host.open(store, root, onHostEvent);
  const items = await host.history();
  const first = items.find((item) => item.role === 'user');
  await loadContextInfo();
  await openSession(async () => items, first && 'text' in first ? first.text.slice(0, 60) : '');
  refreshBalance();
} catch (error) {
  tui.stop();
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
} finally {
  boot.stop();
  status.removeChild(boot);
}
tui.requestRender();
