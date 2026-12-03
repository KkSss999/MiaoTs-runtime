/**
 * DeepSeek, the officially supported provider of this example.
 *
 * `/models` reports ids, context window, output limit and modalities. Prices are not reported, so
 * they come from the table below (USD per million tokens, from pi's DeepSeek catalog). A model
 * missing from both falls back to conservative defaults.
 */
import { THINKING_LEVELS, type ModelSpec, type ThinkingLevel } from '../store.ts';

export const DEEPSEEK = {
  id: 'deepseek',
  name: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  api: 'openai-completions',
  keyEnv: 'DEEPSEEK_API_KEY',
} as const;

const KNOWN: Record<string, Omit<ModelSpec, 'id'>> = {
  'deepseek-flash': {
    name: 'DeepSeek V4.1 Flash',
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    input: ['text', 'image'],
    reasoning: true,
    thinkingLevels: ['low', 'high', 'max'],
    price: { input: 0.3, output: 1.2, cacheRead: 0.006 },
  },
  'deepseek-v4-pro': {
    name: 'DeepSeek V4 Pro',
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    input: ['text'],
    reasoning: true,
    thinkingLevels: ['high', 'max'],
    price: { input: 1.32, output: 3.96, cacheRead: 0.044 },
  },
};

const FALLBACK: Omit<ModelSpec, 'id' | 'name'> = {
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  input: ['text'],
  reasoning: false,
  price: { input: 0, output: 0, cacheRead: 0 },
};

/** Levels from the known table, for models saved before levels were stored. */
export function knownThinkingLevels(modelId: string): ThinkingLevel[] | undefined {
  return KNOWN[modelId]?.thinkingLevels;
}

export class DeepSeekError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function get(path: string, apiKey: string, signal?: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(DEEPSEEK.baseUrl + path, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: signal ?? AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new DeepSeekError(
      `Could not reach DeepSeek: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (response.status === 401) throw new DeepSeekError('DeepSeek rejected this API key.', 401);
  if (!response.ok)
    throw new DeepSeekError(`DeepSeek returned HTTP ${response.status}.`, response.status);
  return response.json();
}

interface RemoteModel {
  id?: unknown;
  name?: unknown;
  context_window?: unknown;
  max_output_tokens?: unknown;
  input_modalities?: unknown;
  effort?: unknown;
}

/** `effort.supported_levels`, kept to levels MiaoTs knows, in MiaoTs order. */
function effortLevels(effort: unknown): ThinkingLevel[] | undefined {
  const levels = (effort as { supported_levels?: unknown } | undefined)?.supported_levels;
  if (!Array.isArray(levels)) return undefined;
  const known = THINKING_LEVELS.filter((level) => levels.includes(level));
  return known.length ? known : undefined;
}

const num = (value: unknown) => (typeof value === 'number' && value > 0 ? value : undefined);

/** Lists the models this key can use, filling gaps from the known table. */
export async function listModels(apiKey: string): Promise<ModelSpec[]> {
  const body = (await get('/models', apiKey)) as { data?: RemoteModel[] };
  const models = (body.data ?? []).filter(
    (m): m is RemoteModel & { id: string } => typeof m.id === 'string',
  );
  if (models.length === 0) throw new DeepSeekError('DeepSeek returned no models for this key.');
  return models.map((remote) => {
    const known = KNOWN[remote.id];
    const base = known ?? { ...FALLBACK, name: remote.id };
    const input = Array.isArray(remote.input_modalities)
      ? (remote.input_modalities.filter((m) => m === 'text' || m === 'image') as (
          | 'text'
          | 'image'
        )[])
      : base.input;
    return {
      id: remote.id,
      name: typeof remote.name === 'string' ? remote.name : base.name,
      contextWindow: num(remote.context_window) ?? base.contextWindow,
      maxOutputTokens: num(remote.max_output_tokens) ?? base.maxOutputTokens,
      input: input.length ? input : ['text'],
      reasoning: remote.effort !== undefined || base.reasoning,
      ...((effortLevels(remote.effort) ?? base.thinkingLevels)
        ? { thinkingLevels: effortLevels(remote.effort) ?? base.thinkingLevels }
        : {}),
      price: base.price,
      priced: Boolean(known),
    };
  });
}

export interface Balance {
  available: boolean;
  /** For example `¥9.24`; one entry per currency. */
  items: { currency: string; total: string; granted: string; toppedUp: string }[];
}

export async function balance(apiKey: string): Promise<Balance> {
  const body = (await get('/user/balance', apiKey)) as {
    is_available?: boolean;
    balance_infos?: {
      currency?: string;
      total_balance?: string;
      granted_balance?: string;
      topped_up_balance?: string;
    }[];
  };
  return {
    available: body.is_available === true,
    items: (body.balance_infos ?? []).map((b) => ({
      currency: b.currency ?? '',
      total: b.total_balance ?? '0',
      granted: b.granted_balance ?? '0',
      toppedUp: b.topped_up_balance ?? '0',
    })),
  };
}

export function formatBalance(b: Balance): string {
  const symbol = (currency: string) =>
    currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `;
  return b.items.map((item) => `${symbol(item.currency)}${item.total}`).join(' ') || '—';
}
