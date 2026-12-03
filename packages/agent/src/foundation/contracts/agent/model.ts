// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

/** Thinking / reasoning level forwarded to the model adapter. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export type MiaoThinkingLevel = (typeof THINKING_LEVELS)[number];

export const ThinkingLevelSchema = z.enum(THINKING_LEVELS);

/** A provider + model selection. Nothing else in Miao hardcodes a model. */
export interface MiaoModelConfig {
  providerId: string;
  modelId: string;
  /** Optional transport pin for an existing provider/model selection. */
  api?: string;
  thinkingLevel?: MiaoThinkingLevel;
  /**
   * Per-session max output override. When omitted the model library's value is
   * used; when that is `null` the provider decides.
   */
  maxOutputTokens?: number;
}

export const MiaoModelConfigSchema = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    api: z.string().min(1).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    maxOutputTokens: z.number().int().positive().optional(),
  })
  .strict();

export interface MiaoProviderInfo {
  id: string;
  name: string;
  configured: boolean;
}

export interface MiaoModelInfo {
  providerId: string;
  modelId: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  /** Max output tokens, or `null` when the model publishes no cap. */
  maxTokens: number | null;
  /** True when the value came from a user override in the model library. */
  overridden?: boolean;
  capabilities?: string[];
}
