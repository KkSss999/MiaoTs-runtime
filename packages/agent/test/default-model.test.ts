import { describe, expect, it } from './vitest-compat';
import type {
  AgentProviderConfig,
  EffectiveModelConfig,
  MiaoModelConfig,
} from '../src/foundation/contracts';
import { resolveDefaultModel, type DefaultModelSource } from '../src/runtime/default-model';

const libraryEntry = (
  providerId: string,
  modelId: string,
  overrides: Partial<EffectiveModelConfig> = {},
): EffectiveModelConfig => ({
  providerId,
  modelId,
  displayName: modelId,
  api: 'openai-completions',
  contextWindow: 100_000,
  maxOutputTokens: 4_096,
  input: ['text'],
  output: ['text'],
  capabilities: ['chat', 'tools'],
  reasoning: false,
  thinking: 'off',
  pricePerMillion: { input: 0, output: 0 },
  enabled: true,
  overridden: false,
  ...overrides,
});

interface SourceOverrides {
  defaults?: (MiaoModelConfig | undefined)[];
  connections?: Record<string, { enabled?: boolean; configured?: boolean }>;
  models?: EffectiveModelConfig[];
  builtInProviderIds?: string[];
  keys?: Record<string, string>;
  faux?: boolean;
  env?: Record<string, string>;
}

function source(overrides: SourceOverrides = {}): DefaultModelSource {
  const connections = overrides.connections ?? {};
  const models = overrides.models ?? [];
  const keys = overrides.keys ?? {};
  const known = new Set(Object.keys(connections));
  return {
    defaults: () => overrides.defaults ?? [],
    connections: {
      get isEmpty() {
        return known.size === 0;
      },
      get knownIds() {
        return known;
      },
      isKnown: (providerId) => known.has(providerId),
      isConfigured: (providerId) => connections[providerId]?.configured === true,
      provider: (providerId) =>
        known.has(providerId)
          ? ({
              id: providerId,
              enabled: connections[providerId]?.enabled !== false,
            } as AgentProviderConfig)
          : undefined,
    },
    catalog: {
      get hasCatalog() {
        return models.length > 0;
      },
      hasModel: (model) =>
        models.some(
          (entry) => entry.providerId === model.providerId && entry.modelId === model.modelId,
        ),
      libraryModels: (providerId) => models.filter((entry) => entry.providerId === providerId),
      providerIds: () => overrides.builtInProviderIds ?? [],
    },
    apiKey: (providerId) => keys[providerId],
    faux: overrides.faux ?? false,
    env: overrides.env ?? {},
  };
}

describe('default model selection', () => {
  it('uses an explicit default when its user connection is configured and the model chats', () => {
    const model = { providerId: 'user-connection', modelId: 'user/model' };
    expect(
      resolveDefaultModel(
        source({
          defaults: [model],
          connections: { 'user-connection': { configured: true } },
          models: [libraryEntry('user-connection', 'user/model')],
        }),
      ),
    ).toEqual(model);
  });

  it('does not use an explicit default from a known but unconfigured connection', () => {
    expect(() =>
      resolveDefaultModel(
        source({
          defaults: [{ providerId: 'user-connection', modelId: 'user/model' }],
          connections: { 'user-connection': { configured: false } },
          models: [libraryEntry('user-connection', 'user/model')],
        }),
      ),
    ).toThrow(/No usable chat model/);
  });

  it('does not use an explicit default whose library entry is disabled or not a chat model', () => {
    for (const entry of [
      libraryEntry('user-connection', 'user/model', { enabled: false }),
      libraryEntry('user-connection', 'user/model', { capabilities: ['structured-output'] }),
    ]) {
      expect(() =>
        resolveDefaultModel(
          source({
            defaults: [{ providerId: 'user-connection', modelId: 'user/model' }],
            connections: { 'user-connection': { configured: true } },
            models: [entry],
          }),
        ),
      ).toThrow(/No usable chat model/);
    }
  });

  it('ignores an explicit default that the model library does not know, then picks from the library', () => {
    expect(
      resolveDefaultModel(
        source({
          defaults: [{ providerId: 'user-connection', modelId: 'not-in-library' }],
          connections: { 'user-connection': { configured: true } },
          models: [libraryEntry('user-connection', 'other')],
        }),
      ),
    ).toEqual({ providerId: 'user-connection', modelId: 'other', thinkingLevel: 'off' });
  });

  it('honours a faux default only in faux mode', () => {
    const faux = { providerId: 'faux', modelId: 'faux-1' };
    const catalog = [libraryEntry('faux', 'faux-1')];
    expect(resolveDefaultModel(source({ defaults: [faux], faux: true, models: catalog }))).toEqual(
      faux,
    );
    // Outside faux mode the faux provider is not a candidate at all.
    expect(() =>
      resolveDefaultModel(source({ defaults: [faux], faux: false, models: catalog })),
    ).toThrow(/No usable chat model/);
  });

  it('allows the developer environment override only while no connection exists', () => {
    const env = { MIAO_AGENT_PROVIDER: 'legacy', MIAO_AGENT_MODEL: 'legacy-model' };
    expect(resolveDefaultModel(source({ env }))).toEqual({
      providerId: 'legacy',
      modelId: 'legacy-model',
    });
    // A configured connection keeps the product catalog authoritative.
    expect(
      resolveDefaultModel(
        source({
          env,
          connections: { 'user-connection': { configured: true } },
          models: [libraryEntry('user-connection', 'm')],
        }),
      ),
    ).toEqual({ providerId: 'user-connection', modelId: 'm', thinkingLevel: 'off' });
    expect(() =>
      resolveDefaultModel(source({ env: { ...env, MIAO_AGENT_LEGACY_ENV: '0' } })),
    ).toThrow(/No model library loaded/);
  });

  it('picks a chat model from the library and records an explicit thinking level', () => {
    expect(
      resolveDefaultModel(
        source({
          connections: { 'user-connection': { configured: true } },
          models: [
            libraryEntry('user-connection', 'jev', { capabilities: ['structured-output'] }),
            libraryEntry('user-connection', 'chatty'),
          ],
        }),
      ),
    ).toEqual({ providerId: 'user-connection', modelId: 'chatty', thinkingLevel: 'off' });
  });

  it('skips a known provider without a key and picks the next known connection', () => {
    expect(
      resolveDefaultModel(
        source({
          connections: { unconfigured: { configured: false }, configured: { configured: true } },
          models: [libraryEntry('unconfigured', 'a'), libraryEntry('configured', 'b')],
        }),
      ),
    ).toEqual({ providerId: 'configured', modelId: 'b', thinkingLevel: 'off' });
  });

  it('reaches a built-in provider only through a developer key and legacy env', () => {
    const builtIn = {
      builtInProviderIds: ['builtin'],
      models: [libraryEntry('builtin', 'm')],
      keys: { builtin: 'sk-test' },
    };
    expect(resolveDefaultModel(source(builtIn))).toEqual({
      providerId: 'builtin',
      modelId: 'm',
      thinkingLevel: 'off',
    });
    expect(() =>
      resolveDefaultModel(source({ ...builtIn, env: { MIAO_AGENT_LEGACY_ENV: '0' } })),
    ).toThrow(/No usable chat model/);
    expect(() => resolveDefaultModel(source({ ...builtIn, keys: {} }))).toThrow(
      /No usable chat model/,
    );
  });

  it('explains whether the library was missing or simply had no chat model', () => {
    expect(() => resolveDefaultModel(source())).toThrow(
      /No model library loaded and no explicit model configured/,
    );
    expect(() =>
      resolveDefaultModel(
        source({ models: [libraryEntry('p', 'm', { capabilities: ['structured-output'] })] }),
      ),
    ).toThrow(/No usable chat model in the model library/);
  });
});
