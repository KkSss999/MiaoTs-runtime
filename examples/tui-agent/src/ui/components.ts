/** Chat and dialog components in a pixel style. They render state; they never call the service. */
import {
  Container,
  Input,
  Markdown,
  SelectList,
  Spacer,
  Text,
  fuzzyFilter,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type SelectItem,
} from '@earendil-works/pi-tui';
import {
  bg,
  c,
  chip,
  fg,
  italic,
  markdownTheme,
  noColor,
  selectTheme,
  type ColorName,
} from './theme.ts';

// ---- pixel art -----------------------------------------------------------------------------

/** Renders a bitmap (`#` = lit) as half-block glyphs: two pixel rows per text line. */
export function pixels(rows: readonly string[], color: (s: string) => string): string[] {
  const out: string[] = [];
  const width = Math.max(...rows.map((r) => r.length));
  for (let y = 0; y < rows.length; y += 2) {
    let line = '';
    for (let x = 0; x < width; x++) {
      const top = rows[y]?.[x] === '#';
      const bottom = rows[y + 1]?.[x] === '#';
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    out.push(color(line));
  }
  return out;
}

const CAT = ['#.......#', '##.....##', '#########', '##.###.##', '#########', '.#######.'];
const WORD = [
  '...........................',
  '#...#.###..###...###.......',
  '##.##..#..#...#.#...#......',
  '#.#.#..#..#####.#...#......',
  '#...#..#..#...#.#...#......',
  '#...#.###.#...#..###.......',
];

/** Prefixes every line of a child with a coloured bar. */
class Gutter implements Component {
  constructor(
    private readonly child: Component,
    private readonly mark: string,
  ) {}
  invalidate(): void {
    this.child.invalidate?.();
  }
  render(width: number): string[] {
    return this.child.render(Math.max(1, width - 3)).map((line) => `${this.mark}  ${line}`);
  }
}

// ---- chat ----------------------------------------------------------------------------------

function speaker(label: string, color: ColorName): Text {
  return new Text(chip(label, color), 0, 0);
}

export class UserMessage extends Container {
  constructor(text: string) {
    super();
    this.addChild(new Spacer(1));
    this.addChild(speaker('YOU', 'pink'));
    this.addChild(
      new Gutter(new Markdown(text, 0, 0, markdownTheme, { color: c.text }), c.pink('▌')),
    );
  }
}

export class AssistantMessage extends Container {
  private text = '';
  private readonly view = new Markdown('', 0, 0, markdownTheme, { color: c.text });
  constructor(initial = '') {
    super();
    this.addChild(new Spacer(1));
    this.addChild(speaker('MIAO', 'yellow'));
    this.addChild(new Gutter(this.view, c.yellow('▌')));
    if (initial) this.append(initial);
  }
  append(delta: string): void {
    this.text += delta;
    this.view.setText(this.text);
  }
}

/** Model reasoning, dimmed. `ThinkingBlock.folded` collapses every block to one line (ctrl+t). */
export class ThinkingBlock implements Component {
  static folded = false;
  private text = '';
  private readonly view = new Text('', 0, 0);
  private readonly body = new Gutter(this.view, c.faint('░'));
  constructor(initial = '') {
    if (initial) this.append(initial);
  }
  append(delta: string): void {
    this.text += delta;
    this.view.setText(italic(c.dim(this.text.trim())));
  }
  invalidate(): void {
    this.view.invalidate();
  }
  render(width: number): string[] {
    const lines = this.text.trim().split('\n').length;
    const head = `${chip('THINK', 'lavender')} ${c.faint(
      ThinkingBlock.folded ? `${lines} lines · ctrl+t to show` : 'ctrl+t to fold',
    )}`;
    return [
      '',
      truncateToWidth(head, width, ''),
      ...(ThinkingBlock.folded ? [] : this.body.render(width)),
    ];
  }
}

export type ToolState = 'pending' | 'success' | 'error';

/** One tool call: a state pixel, the tool name chip, and a short output preview. */
export class ToolCard extends Container {
  private readonly title = new Text('', 0, 0);
  private readonly body = new Text('', 0, 0);
  private readonly preview = new Gutter(this.body, c.faint('░'));

  constructor(
    private readonly name: string,
    private readonly args: string,
  ) {
    super();
    this.addChild(new Spacer(1));
    this.addChild(this.title);
    this.set('pending');
  }

  set(state: ToolState, detail = '', ms?: number): void {
    const color: ColorName = state === 'pending' ? 'lavender' : state === 'success' ? 'sky' : 'red';
    const mark =
      state === 'pending' ? c.dim('□') : state === 'success' ? c.success('■') : c.error('■');
    const time = ms === undefined ? '' : c.faint(`  ${formatMs(ms)}`);
    this.title.setText(`${mark} ${chip(this.name, color)} ${c.muted(this.args)}${time}`);
    const lines = detail.split('\n').filter((line) => line.trim() !== '');
    const shown = lines.slice(0, 5).join('\n');
    const more = lines.length > 5 ? `\n${c.faint(`+${lines.length - 5} lines`)}` : '';
    this.removeChild(this.preview);
    if (shown) {
      this.body.setText((state === 'error' ? c.error(shown) : c.dim(shown)) + more);
      this.addChild(this.preview);
    }
  }
}

export class Notice extends Container {
  constructor(text: string, tone: 'info' | 'warning' | 'error' = 'info') {
    super();
    this.addChild(new Spacer(1));
    const color = tone === 'error' ? c.error : tone === 'warning' ? c.warning : c.dim;
    const mark =
      tone === 'error' ? c.error('■') : tone === 'warning' ? c.warning('■') : c.faint('▪');
    this.addChild(new Gutter(new Text(color(text), 0, 0), mark));
  }
}

export class Welcome implements Component {
  constructor(
    private readonly tagline: string,
    private readonly info: readonly string[] = [],
  ) {}
  invalidate(): void {}
  render(width: number): string[] {
    const cat = pixels(CAT, c.pink);
    const word = pixels(WORD, c.yellow);
    const art = cat.map((line, i) => `  ${line}  ${word[i] ?? ''}`);
    const keys = [
      [chip('/', 'slate', 'paper'), 'commands'],
      [chip('esc', 'slate', 'paper'), 'stop'],
      [chip('^L', 'slate', 'paper'), 'model'],
      [chip('⇧⇥', 'slate', 'paper'), 'thinking'],
      [chip('^C', 'slate', 'paper'), 'quit'],
    ]
      .map(([k, label]) => `${k} ${c.dim(label!)}`)
      .join('  ');
    const lines = ['', ...art, '', `  ${keys}`];
    if (this.info.length)
      lines.push('', ...this.info.map((line) => `  ${c.faint('▪')} ${c.dim(line)}`));
    if (this.tagline) lines.push('', `  ${c.yellow('▶')} ${c.muted(this.tagline)}`);
    return lines.map((line) => truncateToWidth(line, width, ''));
  }
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** USD, from the model's price table. */
  cost: number;
  /** Cache-hit share of the latest request's prompt, 0-100. */
  lastHitRate: number | null;
}
export const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  lastHitRate: null,
});

/** A HUD bar like a game status line, with place, session and loaded context under it. */
export class Footer implements Component {
  place = '';
  session = '';
  context = '';
  access: 'read' | 'read-write' = 'read';
  model = '';
  /** Empty when the model cannot think. */
  thinking = '';
  busy = false;
  balance = '';
  priced = true;
  usage: Usage = emptyUsage();
  invalidate(): void {}
  render(width: number): string[] {
    const bar = noColor ? (s: string) => s : bg('navy');
    const on = (color: ColorName) => (s: string) => (noColor ? s : bar(fg(color)(s)));
    const u = this.usage;
    const left = [
      chip('MIAO', this.busy ? 'yellow' : 'pink'),
      on('yellow')(` ${this.model} `),
      this.thinking
        ? this.thinking === 'off'
          ? on('slate')('◇off ')
          : chip(`◆${this.thinking.toUpperCase()}`, 'lavender')
        : '',
      this.access === 'read-write' ? chip('RW', 'orange') : chip('RO', 'slate', 'paper'),
    ].join('');
    const parts: string[] = [];
    if (u.input || u.output || u.cacheRead) {
      parts.push(on('silver')(`▲${formatTokens(u.input + u.cacheRead + u.cacheWrite)}`));
      parts.push(on('silver')(`▼${formatTokens(u.output)}`));
      if (u.cacheRead) parts.push(on('sky')(`⚡${formatTokens(u.cacheRead)}`));
      if (u.lastHitRate !== null)
        parts.push(on(u.lastHitRate >= 50 ? 'green' : 'orange')(`CH${u.lastHitRate.toFixed(0)}%`));
      parts.push(on('peach')(this.priced ? formatCost(u.cost) : '$?'));
    }
    if (this.balance) parts.push(chip(this.balance, 'moss', 'paper'));
    const right = parts.join(on('slate')(' ')) + bar(' ');
    const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
    const hud = truncateToWidth(left + bar(' '.repeat(gap)) + right, width, '');
    const where = [this.place, this.session, this.context].filter(Boolean).join(c.faint(' ▪ '));
    return [hud, truncateToWidth(c.dim(where), width, c.dim('…'))];
  }
}

export function formatCost(usd: number): string {
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function relativeTime(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

// ---- dialogs -------------------------------------------------------------------------------

/** A chunky block frame with a chip title. */
function frame(title: string, body: readonly string[], width: number): string[] {
  const edge = c.dim;
  const inner = Math.max(10, width - 4);
  const label = chip(title.toUpperCase(), 'pink');
  const top =
    edge('▛▀') + label + edge('▀'.repeat(Math.max(0, width - 3 - visibleWidth(label))) + '▜');
  const rows = body.map((line) => {
    const cut = truncateToWidth(line, inner, '…');
    return `${edge('▌')} ${cut}${' '.repeat(Math.max(0, inner - visibleWidth(cut)))} ${edge('▐')}`;
  });
  return [top, ...rows, edge('▙' + '▄'.repeat(Math.max(0, width - 2)) + '▟')];
}

const hint = (...pairs: [string, string][]) =>
  pairs.map(([k, label]) => `${chip(k, 'slate', 'paper')} ${c.dim(label)}`).join('  ');

abstract class Dialog implements Component, Focusable {
  protected readonly input = new Input({ prompt: c.pink('▶ ') });
  private isFocused = false;
  get focused(): boolean {
    return this.isFocused;
  }
  set focused(value: boolean) {
    this.isFocused = value;
    this.input.focused = value;
  }
  invalidate(): void {
    this.input.invalidate();
  }
  abstract handleInput(data: string): void;
  abstract render(width: number): string[];
}

export interface PickerOptions {
  title: string;
  items: SelectItem[];
  selected?: string;
  onDone(item: SelectItem | null): void;
}

/** Type-to-filter list. Enter picks, Esc cancels. */
export class Picker extends Dialog {
  private list: SelectList;
  private query = '';

  constructor(private readonly options: PickerOptions) {
    super();
    this.list = this.build(options.items);
    const index = options.items.findIndex((item) => item.value === options.selected);
    if (index >= 0) this.list.setSelectedIndex(index);
  }

  private build(items: SelectItem[]): SelectList {
    const list = new SelectList(items, 10, selectTheme, {
      minPrimaryColumnWidth: 24,
      maxPrimaryColumnWidth: 48,
    });
    list.onSelect = (item) => this.options.onDone(item);
    list.onCancel = () => this.options.onDone(null);
    return list;
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) return this.options.onDone(null);
    if (
      matchesKey(data, 'up') ||
      matchesKey(data, 'down') ||
      matchesKey(data, 'enter') ||
      matchesKey(data, 'pageUp') ||
      matchesKey(data, 'pageDown')
    )
      return this.list.handleInput(data);
    this.input.handleInput(data);
    const query = this.input.getValue();
    if (query === this.query) return;
    this.query = query;
    const items = query
      ? fuzzyFilter(this.options.items, query, (item) => `${item.label} ${item.description ?? ''}`)
      : this.options.items;
    this.list = this.build(items);
  }

  render(width: number): string[] {
    const inner = Math.max(10, width - 4);
    return frame(
      this.options.title,
      [
        ...this.input.render(inner),
        c.faint('▪'.repeat(inner)),
        ...this.list.render(inner),
        '',
        hint(['type', 'filter'], ['↑↓', 'move'], ['enter', 'select'], ['esc', 'cancel']),
      ],
      width,
    );
  }
}

export interface FormField {
  key: string;
  label: string;
  hint?: string;
  initial?: string;
  choices?: readonly string[];
  required?: boolean;
  /** Masked on screen; only the last four characters are shown. */
  secret?: boolean;
}

const masked = (value: string) =>
  value.length <= 8 ? '•'.repeat(value.length) : `${'•'.repeat(8)}${value.slice(-4)}`;

export interface FormOptions {
  title: string;
  fields: FormField[];
  onDone(values: Record<string, string> | null): void;
}

/** One field at a time. Enter goes forward, Esc goes back, Esc on the first field cancels. */
export class Form extends Dialog {
  private step = 0;
  private readonly values: Record<string, string> = {};
  private list: SelectList | undefined;
  private error = '';
  /** Shown while the caller verifies the answers, e.g. checks an API key. */
  busyText = '';

  /** Reopens a field with an error, e.g. after the caller rejected the answers. */
  fail(key: string, message: string): void {
    const index = this.options.fields.findIndex((f) => f.key === key);
    if (index >= 0) this.step = index;
    this.busyText = '';
    this.enter();
    this.error = message;
  }

  constructor(private readonly options: FormOptions) {
    super();
    this.enter();
  }

  private get field(): FormField {
    return this.options.fields[this.step]!;
  }

  private enter(): void {
    const field = this.field;
    const value = this.values[field.key] ?? field.initial ?? '';
    this.error = '';
    if (field.choices) {
      this.list = new SelectList(
        field.choices.map((choice) => ({ value: choice, label: choice })),
        6,
        selectTheme,
      );
      const index = field.choices.indexOf(value);
      if (index >= 0) this.list.setSelectedIndex(index);
      this.list.onSelect = (item) => this.accept(item.value);
      this.list.onCancel = () => this.back();
    } else {
      this.list = undefined;
      this.input.setValue(value);
      this.input.handleInput('\x05'); // ctrl+e: cursor after the prefilled value
    }
  }

  private accept(raw: string): void {
    const value = raw.trim();
    if (!value && this.field.required !== false) {
      this.error = `${this.field.label} is required.`;
      return;
    }
    this.values[this.field.key] = value;
    if (this.step === this.options.fields.length - 1)
      return this.options.onDone({ ...this.values });
    this.step += 1;
    this.enter();
  }

  private back(): void {
    if (this.step === 0) return this.options.onDone(null);
    this.step -= 1;
    this.enter();
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) return this.back();
    if (this.list) return this.list.handleInput(data);
    if (matchesKey(data, 'enter')) return this.accept(this.input.getValue());
    this.error = '';
    this.input.handleInput(data);
  }

  render(width: number): string[] {
    const inner = Math.max(10, width - 4);
    const fields = this.options.fields;
    const total = fields.length;
    // A pixel progress bar: one cell per field.
    const progress = fields
      .map((_, i) =>
        i < this.step ? c.success('■') : i === this.step ? c.yellow('■') : c.faint('□'),
      )
      .join(' ');
    const done = fields.slice(0, this.step).map((f) => {
      const value = this.values[f.key] ?? '';
      return `${c.success('■')} ${c.dim(f.label.padEnd(14))} ${c.muted(f.secret ? masked(value) : value)}`;
    });
    const field = this.field;
    const last = this.step === total - 1;
    return frame(
      this.options.title,
      [
        `${progress}  ${c.dim(`${this.step + 1}/${total}`)}`,
        '',
        ...done,
        ...(done.length ? [''] : []),
        `${c.yellow('■')} ${fg('yellow')(field.label)}`,
        ...(field.hint ? [c.dim(field.hint)] : []),
        ...(this.list
          ? this.list.render(inner)
          : field.secret
            ? [`${c.pink('▶ ')}${c.text(masked(this.input.getValue()))}${c.yellow('█')}`]
            : this.input.render(inner)),
        ...(this.busyText ? [c.yellow(this.busyText)] : []),
        ...(this.error ? [c.error(`■ ${this.error}`)] : []),
        '',
        this.list
          ? hint(['↑↓', 'move'], ['enter', 'choose'], ['esc', 'back'])
          : hint(['enter', last ? 'save' : 'next'], ['esc', this.step === 0 ? 'cancel' : 'back']),
      ],
      width,
    );
  }
}
