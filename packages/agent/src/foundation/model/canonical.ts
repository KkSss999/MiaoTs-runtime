// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import {
  ExecutionJsonSchema,
  parseExecutionWire,
  type ExecutionJson,
} from '../contracts/execution/index';

/**
 * Canonical model messages.
 *
 * The model system owns this codec, independent of vendor SDK types and transport framing.
 * An executor translates messages *into* these values, and a protocol adapter
 * translates these values into a provider request. Both directions are
 * versioned, so a stored model input or completion stays decodable after the
 * executor or a provider SDK changes.
 */
export const MODEL_CODEC_VERSION = 1;

export const MODEL_PROTOCOLS = [
  'openai-completions',
  'anthropic-messages',
  'openai-responses',
] as const;

export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number];

export const MODEL_STOP_REASONS = [
  'stop',
  'length',
  'tool-calls',
  'content-filter',
  'error',
  'aborted',
] as const;

export type ModelStopReason = (typeof MODEL_STOP_REASONS)[number];

export const MODEL_MESSAGE_ROLES = ['system', 'user', 'assistant', 'tool'] as const;

export type ModelMessageRole = (typeof MODEL_MESSAGE_ROLES)[number];

const Identifier = z.string().min(1).max(400);

export const TextPartSchema = z
  .object({ type: z.literal('text'), text: z.string().max(2_000_000) })
  .strict();

export const ReasoningPartSchema = z
  .object({ type: z.literal('reasoning'), text: z.string().max(2_000_000) })
  .strict();

export const ImagePartSchema = z
  .object({
    type: z.literal('image'),
    mimeType: z.string().min(1).max(200),
    data: z.string().min(1),
  })
  .strict();

export const ToolCallPartSchema = z
  .object({
    type: z.literal('tool-call'),
    id: Identifier,
    name: Identifier,
    arguments: ExecutionJsonSchema,
  })
  .strict();

export const ToolResultPartSchema = z
  .object({
    type: z.literal('tool-result'),
    callId: Identifier,
    name: Identifier,
    /** Text the tool returned. Images stay files, referenced by the caller. */
    content: z.string().max(2_000_000),
    isError: z.boolean().optional(),
  })
  .strict();

export const ModelContentPartSchema = z.discriminatedUnion('type', [
  TextPartSchema,
  ReasoningPartSchema,
  ImagePartSchema,
  ToolCallPartSchema,
  ToolResultPartSchema,
]);

export type ModelContentPart = z.infer<typeof ModelContentPartSchema>;

export const ModelMessageSchema = z
  .object({
    role: z.enum(MODEL_MESSAGE_ROLES),
    parts: z.array(ModelContentPartSchema).min(1).max(2_000),
    /** Present on `tool` messages that answer one concrete call. */
    toolCallId: Identifier.optional(),
  })
  .strict()
  .superRefine((message, ctx) => {
    if (message.role === 'assistant' && message.parts.some((part) => part.type === 'tool-result')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'An assistant message cannot carry tool results',
      });
    }
    if (message.role !== 'assistant' && message.parts.some((part) => part.type === 'tool-call')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Only an assistant message can carry tool calls',
      });
    }
    if (message.role === 'system' && message.parts.some((part) => part.type !== 'text')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A system message may only contain text',
      });
    }
  });

export type ModelMessage = z.infer<typeof ModelMessageSchema>;

export const ModelToolDescriptorSchema = z
  .object({
    name: Identifier,
    description: z.string().max(20_000),
    /** A JSON Schema object. Framework schema builders are serialised before they arrive here. */
    parameters: ExecutionJsonSchema,
  })
  .strict();

export type ModelToolDescriptor = z.infer<typeof ModelToolDescriptorSchema>;

export const ModelReasoningSettingSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('off') }).strict(),
  z.object({ mode: z.literal('effort'), effort: z.enum(['low', 'medium', 'high']) }).strict(),
]);

export type ModelReasoningSetting = z.infer<typeof ModelReasoningSettingSchema>;

export const ModelSettingsSchema = z
  .object({
    maxOutputTokens: z.number().int().positive().nullable().optional(),
    temperature: z.number().min(0).max(2).optional(),
    reasoning: ModelReasoningSettingSchema.optional(),
  })
  .strict();

export type ModelSettings = z.infer<typeof ModelSettingsSchema>;

/** The versioned payload a provider request is built from. */
export const CanonicalModelRequestBodySchema = z
  .object({
    schemaVersion: z.literal(MODEL_CODEC_VERSION),
    // Empty is a valid *shape* (an executor may journal a request before it has
    // history); whether a provider accepts it is the provider's answer, not this codec's.
    messages: z.array(ModelMessageSchema).max(4_000),
    tools: z.array(ModelToolDescriptorSchema).max(512).optional(),
    settings: ModelSettingsSchema.optional(),
  })
  .strict();

export type CanonicalModelRequestBody = z.infer<typeof CanonicalModelRequestBodySchema>;

/** A stored model input: the route plus the body it applies to. */
export const CanonicalModelInputSchema = z
  .object({
    schemaVersion: z.literal(MODEL_CODEC_VERSION),
    model: z
      .object({
        providerId: Identifier,
        modelId: Identifier,
        protocol: z.enum(MODEL_PROTOCOLS),
      })
      .strict(),
    body: CanonicalModelRequestBodySchema,
  })
  .strict();

export type CanonicalModelInput = z.infer<typeof CanonicalModelInputSchema>;

/** Usage exactly as a provider reported it, before it is normalised. */
export const CanonicalUsageWireSchema = z
  .object({
    /** Prompt tokens including the cached ones, i.e. the provider's own number. */
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    reasoningTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    /** Provider-reported USD. `undefined` lets model-system estimate from the library price. */
    costUsd: z.number().nonnegative().optional(),
  })
  .strict();

export type CanonicalUsageWire = z.infer<typeof CanonicalUsageWireSchema>;

export const CanonicalToolCallSchema = z
  .object({ id: Identifier, name: Identifier, arguments: ExecutionJsonSchema })
  .strict();

export type CanonicalToolCall = z.infer<typeof CanonicalToolCallSchema>;

export const CanonicalModelCompletionSchema = z
  .object({
    schemaVersion: z.literal(MODEL_CODEC_VERSION),
    text: z.string(),
    reasoning: z.string(),
    toolCalls: z.array(CanonicalToolCallSchema),
    stopReason: z.enum(MODEL_STOP_REASONS),
    usage: CanonicalUsageWireSchema,
    providerRequestId: Identifier.optional(),
    errorMessage: z.string().max(4_000).optional(),
  })
  .strict();

export type CanonicalModelCompletion = z.infer<typeof CanonicalModelCompletionSchema>;

const ChunkBase = { sequence: z.number().int().nonnegative() };

/** One ordered streaming update. `sequence` is stamped by model-system, never by a provider. */
export const CanonicalStreamChunkSchema = z.discriminatedUnion('type', [
  z.object({ ...ChunkBase, type: z.literal('text-delta'), text: z.string() }).strict(),
  z.object({ ...ChunkBase, type: z.literal('reasoning-delta'), text: z.string() }).strict(),
  z
    .object({ ...ChunkBase, type: z.literal('tool-call-start'), id: Identifier, name: Identifier })
    .strict(),
  z
    .object({
      ...ChunkBase,
      type: z.literal('tool-call-arguments'),
      id: Identifier,
      delta: z.string(),
    })
    .strict(),
  z.object({ ...ChunkBase, type: z.literal('tool-call-end'), id: Identifier }).strict(),
  z.object({ ...ChunkBase, type: z.literal('usage'), usage: CanonicalUsageWireSchema }).strict(),
  z
    .object({ ...ChunkBase, type: z.literal('finish'), reason: z.enum(MODEL_STOP_REASONS) })
    .strict(),
  z
    .object({
      ...ChunkBase,
      type: z.literal('error'),
      code: z.string().min(1).max(200),
      message: z.string().max(4_000),
    })
    .strict(),
]);

export type CanonicalStreamChunk = z.infer<typeof CanonicalStreamChunkSchema>;

/** What a protocol adapter emits; the engine stamps `sequence`. */
export type CanonicalStreamChunkBody =
  | Omit<Extract<CanonicalStreamChunk, { type: 'text-delta' }>, 'sequence'>
  | Omit<Extract<CanonicalStreamChunk, { type: 'reasoning-delta' }>, 'sequence'>
  | Omit<Extract<CanonicalStreamChunk, { type: 'tool-call-start' }>, 'sequence'>
  | Omit<Extract<CanonicalStreamChunk, { type: 'tool-call-arguments' }>, 'sequence'>
  | Omit<Extract<CanonicalStreamChunk, { type: 'tool-call-end' }>, 'sequence'>
  | Omit<Extract<CanonicalStreamChunk, { type: 'usage' }>, 'sequence'>
  | Omit<Extract<CanonicalStreamChunk, { type: 'finish' }>, 'sequence'>
  | Omit<Extract<CanonicalStreamChunk, { type: 'error' }>, 'sequence'>;

function encode<T>(schema: z.ZodType<T>, value: unknown): ExecutionJson {
  const parsed = schema.parse(value);
  return JSON.parse(JSON.stringify(parsed)) as ExecutionJson;
}

function decode<T>(schema: z.ZodType<T>, value: unknown): T {
  return parseExecutionWire(schema, value);
}

export function encodeCanonicalRequestBody(value: CanonicalModelRequestBody): ExecutionJson {
  // Zod already clones and validates every field; retain JSON's omission of optional undefined fields.
  const parsed = CanonicalModelRequestBodySchema.parse(value);
  const omitUndefined = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    for (const [key, field] of Object.entries(node)) {
      if (field === undefined) delete (node as Record<string, unknown>)[key];
      else omitUndefined(field);
    }
  };
  omitUndefined(parsed);
  return parsed as ExecutionJson;
}

export function decodeCanonicalRequestBody(value: unknown): CanonicalModelRequestBody {
  return decode(CanonicalModelRequestBodySchema, value);
}

export function encodeCanonicalModelInput(value: CanonicalModelInput): ExecutionJson {
  return encode(CanonicalModelInputSchema, value);
}

export function decodeCanonicalModelInput(value: unknown): CanonicalModelInput {
  return decode(CanonicalModelInputSchema, value);
}

export function encodeCanonicalCompletion(value: CanonicalModelCompletion): ExecutionJson {
  return encode(CanonicalModelCompletionSchema, value);
}

export function decodeCanonicalCompletion(value: unknown): CanonicalModelCompletion {
  return decode(CanonicalModelCompletionSchema, value);
}

export function encodeCanonicalStreamChunk(value: CanonicalStreamChunk): ExecutionJson {
  return encode(CanonicalStreamChunkSchema, value);
}

export function decodeCanonicalStreamChunk(value: unknown): CanonicalStreamChunk {
  return decode(CanonicalStreamChunkSchema, value);
}

/** Convenience constructor: system prompt becomes the first canonical message. */
export function canonicalRequestBody(input: {
  messages: readonly ModelMessage[];
  tools?: readonly ModelToolDescriptor[];
  settings?: ModelSettings;
  system?: string;
}): CanonicalModelRequestBody {
  const messages: ModelMessage[] = [];
  if (input.system !== undefined && input.system.length > 0) {
    messages.push({ role: 'system', parts: [{ type: 'text', text: input.system }] });
  }
  messages.push(...input.messages);
  return {
    schemaVersion: MODEL_CODEC_VERSION,
    messages,
    ...(input.tools && input.tools.length > 0 ? { tools: [...input.tools] } : {}),
    ...(input.settings ? { settings: input.settings } : {}),
  };
}

/** Text-only convenience used by the chat client and simple adapters. */
export function textMessage(role: Exclude<ModelMessageRole, 'tool'>, text: string): ModelMessage {
  return { role, parts: [{ type: 'text', text }] };
}
