import { createHash } from 'node:crypto';
import { Type } from '../model/native/index';
import type { AgentTool, AgentToolResult } from '../core';
import { FileReadOperationSchema } from '../foundation/contracts/file-operations';
import {
  isResourceAddressError,
  parseResourceAddress,
} from '../foundation/contracts/resource-address';
import { TEMP_RESULT_LIMITS } from '../foundation/contracts/result-resource';
import type { ContextResultStore } from '../context/spill';

const fallback = (): AgentTool => ({
  name: 'file_read',
  label: 'Read a resource',
  description:
    'Read an offered skill with resource skill:///id. File and service resources require their Host provider.',
  parameters: Type.Object({
    op: Type.Union([Type.Literal('read'), Type.Literal('describe')]),
    resource: Type.String(),
    maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 24000 })),
    range: Type.Optional(
      Type.Object({
        unit: Type.Literal('bytes'),
        offset: Type.Integer({ minimum: 0 }),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 24000 })),
      }),
    ),
  }),
  execute: async () =>
    result({
      state: 'unavailable',
      code: 'RESOURCE_UNSUPPORTED',
      message: 'No provider owns this resource in the current session.',
    }),
});
const result = (value: Record<string, unknown>): AgentToolResult<Record<string, unknown>> => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  details: value,
});
/** Preserve the native file schema while offering the resource forms the wrapper handles. */
const resourceReadParameters = (scheme: 'skill' | 'result') =>
  Type.Object(
    {
      op: Type.Literal('read'),
      resource: Type.String({ minLength: 1, maxLength: 2048, pattern: `^${scheme}://` }),
      version: Type.Optional(
        Type.Object(
          {
            versionId: Type.String({ minLength: 1, maxLength: 200 }),
            contentHash: Type.String({ pattern: '^[0-9a-f]{64}$' }),
          },
          { additionalProperties: false },
        ),
      ),
      range: Type.Optional(
        Type.Object(
          {
            unit: Type.Literal('bytes'),
            offset: Type.Integer({ minimum: 0 }),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 24000 })),
          },
          { additionalProperties: false },
        ),
      ),
      maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 24000 })),
    },
    { additionalProperties: false },
  );
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function textPage(
  resource: string,
  text: string,
  input: Extract<ReturnType<typeof FileReadOperationSchema.parse>, { op: 'read' }>,
  proof?: unknown,
) {
  if (input.range && input.range.unit !== 'bytes')
    return result({
      state: 'unavailable',
      code: 'RESOURCE_UNSUPPORTED',
      message: 'Local skill and result resources use byte ranges.',
    });
  const hash = digest(text),
    version = { versionId: hash, contentHash: hash };
  if (input.version && (input.version.contentHash !== hash || input.version.versionId !== hash))
    return result({
      state: 'unavailable',
      code: 'RESOURCE_CONFLICT',
      message: 'The resource version changed.',
    });
  const bytes = Buffer.from(text),
    requested = [input.maxBytes, input.maxChars, input.range?.limit].filter(
      (value): value is number => value !== undefined,
    ),
    defaultPage = resource.startsWith('skill://')
      ? TEMP_RESULT_LIMITS.maxPageBytes
      : TEMP_RESULT_LIMITS.defaultPageBytes,
    limit = Math.min(
      requested.length ? Math.min(...requested) : defaultPage,
      TEMP_RESULT_LIMITS.maxPageBytes,
    );
  let start = Math.min(input.range?.offset ?? 0, bytes.length),
    end = Math.min(start + limit, bytes.length);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  while (end > start && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  if (end === start && start < bytes.length) {
    end = start + 1;
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end++;
  }
  const partial = start > 0 || end < bytes.length;
  return result({
    state: 'ok',
    resource,
    version,
    contentType: 'text/plain',
    coverage: partial ? 'partial' : 'full',
    truncated: end < bytes.length,
    cursor: null,
    value: {
      kind: 'text',
      text: bytes.subarray(start, end).toString('utf8'),
      bytes: bytes.length,
      range: { unit: 'bytes', offset: start, end, nextOffset: end < bytes.length ? end : null },
      ...(proof ? { skillProof: proof } : {}),
    },
  });
}

/** Session-local providers keep the existing offered-skill adoption and private result authority. */
export function withSkillResourceRead(base: AgentTool | undefined, reader: AgentTool): AgentTool {
  const tool = base ?? fallback();
  return {
    ...tool,
    parameters: Type.Unsafe({
      type: 'object',
      anyOf: [tool.parameters, resourceReadParameters('skill')],
    }),
    description:
      tool.description +
      ' Read offered skills using file_read {op:"read",resource:"skill:///id"}; reading never grants permissions.',
    execute: async (id, params, signal, onUpdate) => {
      const raw = params as { resource?: unknown };
      if (typeof raw.resource !== 'string' || !raw.resource.startsWith('skill://'))
        return tool.execute(id, params, signal, onUpdate);
      const input = FileReadOperationSchema.parse(params),
        address = parseResourceAddress(input.resource);
      if (isResourceAddressError(address) || address.scheme !== 'skill')
        throw new Error('RESOURCE_INVALID');
      if (input.op !== 'read')
        return result({
          state: 'unavailable',
          code: 'RESOURCE_UNSUPPORTED',
          message: 'Read one of the skills offered in the current task.',
        });
      const name = address.path ?? address.id ?? address.collection;
      const read = await reader.execute(id, { name }, signal, onUpdate);
      const text = read.content
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .slice(0, 1)
        .join('\n');
      return textPage(input.resource, text, input, read.details);
    },
  };
}
export function withResultResourceRead(
  base: AgentTool,
  store: ContextResultStore,
  canSeeImages: () => boolean = () => true,
): AgentTool {
  return {
    ...base,
    parameters: Type.Unsafe({
      type: 'object',
      anyOf: [base.parameters, resourceReadParameters('result')],
    }),
    description:
      base.description +
      " Read this session's full tool results and saved screenshots at result://temporary/id using a byte range.",
    execute: async (id, params, signal, onUpdate) => {
      const raw = params as { resource?: unknown };
      if (typeof raw.resource !== 'string' || !raw.resource.startsWith('result://'))
        return base.execute(id, params, signal, onUpdate);
      const input = FileReadOperationSchema.parse(params),
        address = parseResourceAddress(input.resource);
      if (
        isResourceAddressError(address) ||
        address.scheme !== 'result' ||
        address.collection !== 'temporary' ||
        !address.id
      )
        throw new Error('RESOURCE_INVALID');
      if (input.op !== 'read')
        return result({
          state: 'unavailable',
          code: 'RESOURCE_UNSUPPORTED',
          message: 'Use read on a result reference returned by this session.',
        });
      signal?.throwIfAborted();
      const image = await store.readImage?.(address.id);
      if (image) {
        if (!canSeeImages())
          return result({
            state: 'unavailable',
            code: 'CONTEXT_RESULT_IMAGE_UNAVAILABLE',
            message: 'The selected model cannot receive this image.',
          });
        const bytes = Buffer.from(image.base64, 'base64').length,
          hash = digest(image.base64),
          version = { versionId: hash, contentHash: hash };
        const summary = {
          state: 'ok',
          resource: input.resource,
          version,
          contentType: image.mimeType,
          coverage: 'full',
          truncated: false,
          cursor: null,
          value: { kind: 'image', bytes, imageIncluded: true },
        };
        if (
          input.version &&
          (input.version.contentHash !== hash || input.version.versionId !== hash)
        )
          return result({
            state: 'unavailable',
            code: 'RESOURCE_CONFLICT',
            message: 'The resource version changed.',
          });
        return {
          content: [
            { type: 'text', text: JSON.stringify(summary) },
            { type: 'image', data: image.base64, mimeType: image.mimeType as 'image/png' },
          ],
          details: summary,
        };
      }
      return textPage(input.resource, await store.read(address.id), input);
    },
  };
}

export function createResultResourceReadTool(store: ContextResultStore): AgentTool {
  return withResultResourceRead(fallback(), store);
}
