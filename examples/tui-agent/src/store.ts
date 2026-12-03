/**
 * Host-owned settings for the example: provider connections, model parameters and the last
 * session. API keys entered in the TUI live in `auth.json` (mode 0600), separate from settings;
 * a provider may instead name an environment variable. MiaoTs owns Sessions, Tasks and
 * transcripts in `agent.sqlite`.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderApiFormat } from '@miao/agent';

export interface ModelSpec {
  id: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  input: ('text' | 'image')[];
  reasoning: boolean;
  /** USD per million tokens. `input` is the cache-miss price. */
  price: { input: number; output: number; cacheRead: number };
  /** False when the price is unknown and shown as zero. */
  priced?: boolean;
  /** Reasoning levels the provider accepts, weakest first. Absent: the model cannot think. */
  thinkingLevels?: ThinkingLevel[];
}

/** MiaoTs thinking levels other than `off`. */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export interface ProviderEntry {
  id: string;
  baseUrl: string;
  api: ProviderApiFormat;
  /** Environment variable holding the key, used when no key is stored. */
  apiKeyEnv?: string;
  /** Older settings stored bare model ids. */
  models: (ModelSpec | string)[];
}

export interface Settings {
  providers: ProviderEntry[];
  agentId?: string;
  sessionId?: string;
  model?: { providerId: string; modelId: string; thinkingLevel?: 'off' | ThinkingLevel };
  access?: 'read' | 'read-write';
}

export const FAUX_MODEL = { providerId: 'faux', modelId: 'faux-1' } as const;
export const API_FORMATS: readonly ProviderApiFormat[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
];

export function specOf(model: ModelSpec | string): ModelSpec {
  return typeof model === 'string'
    ? {
        id: model,
        name: model,
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        input: ['text'],
        reasoning: false,
        price: { input: 0, output: 0, cacheRead: 0 },
        priced: false,
      }
    : model;
}

const writePrivate = (file: string, text: string) => {
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
};

export class Store {
  readonly dir = process.env.MIAO_TUI_HOME ?? join(homedir(), '.miao-tui');
  settings: Settings;
  private auth: Record<string, { apiKey: string }>;

  constructor() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const read = <T>(name: string, fallback: T): T => {
      const file = this.path(name);
      return existsSync(file)
        ? { ...fallback, ...(JSON.parse(readFileSync(file, 'utf8')) as T) }
        : fallback;
    };
    this.settings = read<Settings>('settings.json', { providers: [] });
    this.auth = read<Record<string, { apiKey: string }>>('auth.json', {});
  }

  path(name: string): string {
    return join(this.dir, name);
  }

  /** The database key is created once and kept readable by this user only. */
  storageKey(): Buffer {
    const file = this.path('storage.key');
    if (existsSync(file)) return Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
    const key = randomBytes(32);
    writePrivate(file, key.toString('hex'));
    return key;
  }

  save(): void {
    writePrivate(this.path('settings.json'), JSON.stringify(this.settings, null, 2) + '\n');
  }

  apiKey(provider: ProviderEntry): string | undefined {
    return (
      this.auth[provider.id]?.apiKey ??
      (provider.apiKeyEnv ? process.env[provider.apiKeyEnv] : undefined)
    );
  }

  setApiKey(providerId: string, apiKey: string): void {
    this.auth[providerId] = { apiKey };
    writePrivate(this.path('auth.json'), JSON.stringify(this.auth, null, 2) + '\n');
  }

  provider(id: string): ProviderEntry | undefined {
    return this.settings.providers.find((p) => p.id === id);
  }

  upsertProvider(entry: ProviderEntry): void {
    this.settings.providers = [...this.settings.providers.filter((p) => p.id !== entry.id), entry];
    this.save();
  }
}
