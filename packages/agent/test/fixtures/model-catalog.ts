import type { EffectiveModelConfig } from '../../src/foundation/contracts/models/types';
type ModelTemplate = Omit<EffectiveModelConfig, 'enabled' | 'overridden'> & {
  family: string;
  sourceNote: string;
};

/** Static model data for tests and developer-only smoke scripts; never used by the desktop product. */
export const MODEL_TEMPLATES: ModelTemplate[] = [
  {
    providerId: 'openrouter',
    modelId: 'deepseek/deepseek-v4.1-flash',
    displayName: 'DeepSeek: DeepSeek V4.1 Flash',
    api: 'openai-completions',
    family: 'deepseek',
    contextWindow: 1_000_000,
    maxOutputTokens: 262_144,
    input: ['text', 'image'],
    output: ['text'],
    capabilities: ['chat', 'tools', 'vision'],
    reasoning: true,
    thinking: 'off',
    pricePerMillion: { input: 0.13, output: 0.52 },
    sourceNote: 'Test fixture only.',
  },
  {
    providerId: 'openrouter',
    modelId: 'typesafe/jev-1.13',
    displayName: 'TypeSafe: Jev 1.13',
    api: 'openai-completions',
    family: 'jev',
    contextWindow: 32_768,
    maxOutputTokens: null,
    input: ['text'],
    output: ['structured'],
    capabilities: ['structured-output'],
    reasoning: false,
    thinking: 'off',
    pricePerMillion: { input: 0.042, output: 0 },
    sourceNote: 'Test fixture only.',
  },
];

export function findTemplate(providerId: string, modelId: string): ModelTemplate | undefined {
  return MODEL_TEMPLATES.find(
    (template) => template.providerId === providerId && template.modelId === modelId,
  );
}

export function effectiveCatalogFromTemplates(
  templates: ModelTemplate[] = MODEL_TEMPLATES,
): EffectiveModelConfig[] {
  return templates.map((template) => ({
    providerId: template.providerId,
    modelId: template.modelId,
    displayName: template.displayName,
    api: template.api,
    contextWindow: template.contextWindow,
    maxOutputTokens: template.maxOutputTokens,
    input: template.input,
    output: template.output,
    capabilities: template.capabilities,
    reasoning: template.reasoning,
    thinking: template.thinking,
    pricePerMillion: template.pricePerMillion,
    enabled: true,
    overridden: false,
  }));
}
