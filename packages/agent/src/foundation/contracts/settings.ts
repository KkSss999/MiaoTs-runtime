import { z } from 'zod';
import { MiaoModelConfigSchema } from './agent/model';

export const PROVIDER_RETRY_LIMITS = {
  maxRetries: { min: 0, max: 10 },
  maxRetryDelayMs: { min: 0, max: 600_000 },
} as const;
export const FILE_ACCESS_MODES = ['off', 'read', 'read-write'] as const;
export type FileAccessMode = (typeof FILE_ACCESS_MODES)[number];
const retry = z
  .object({
    maxRetries: z.number().int().min(0).max(10),
    maxRetryDelayMs: z.number().int().min(0).max(600_000),
  })
  .strict();
/** Framework settings only. Old application fields remain opaque during historical reads. */
export const MiaoSettingsSchema = z
  .object({
    scopeRoot: z.string().trim().min(1),
    retry,
    fileAccess: z.enum(FILE_ACCESS_MODES),
    defaultModel: MiaoModelConfigSchema.optional(),
    judgmentModels: z.record(z.string(), MiaoModelConfigSchema).optional(),
  })
  .passthrough();
export type MiaoSettings = z.infer<typeof MiaoSettingsSchema>;
export const MiaoSettingsPatchSchema = MiaoSettingsSchema.partial().extend({
  retry: retry.partial().optional(),
});
export type MiaoSettingsPatch = z.infer<typeof MiaoSettingsPatchSchema>;
export function defaultSettings(scopeRoot: string): MiaoSettings {
  return MiaoSettingsSchema.parse({
    scopeRoot,
    retry: { maxRetries: 2, maxRetryDelayMs: 60_000 },
    fileAccess: 'read-write',
  });
}
export function parseSettings(raw: unknown, defaults: MiaoSettings): MiaoSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return structuredClone(defaults);
  const input = raw as Record<string, unknown>,
    result = { ...structuredClone(defaults), ...structuredClone(input) };
  for (const [name, schema] of Object.entries(MiaoSettingsSchema.shape)) {
    const parsed = schema.safeParse(input[name]);
    if (parsed.success && parsed.data !== undefined) result[name] = parsed.data;
    else if (defaults[name] === undefined) delete result[name];
    else result[name] = structuredClone(defaults[name]);
  }
  return MiaoSettingsSchema.parse(result);
}
