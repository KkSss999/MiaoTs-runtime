import { contextHash, toolsFingerprint } from '../foundation/tools/hashing';
import type { Context, Message, Tool } from '../foundation/contracts/model-protocol';
import type { AgentTool, PreparedAgentRequest, PreparedAgentRequestWire } from './protocol';

export interface ToolAuthorization {
  tool: AgentTool;
  descriptorHash: string;
  execute: AgentTool['execute'];
  prepareArguments: AgentTool['prepareArguments'];
  executionResource: AgentTool['executionResource'];
  executionMode: AgentTool['executionMode'];
  replay: AgentTool['replay'];
  subtoolsHash: string | null;
  auditMetadataHash: string | null;
}
/** Only this module can construct provenance; no caller can register an arbitrary wrapper. */
const capturedTools = new WeakMap<
  AgentTool,
  { source: ToolAuthorization; captured: ToolAuthorization }
>();
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
export function toolDescriptor(tool: Tool): Tool {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}
function descriptorHash(tool: Tool): string {
  return contextHash(toolDescriptor(tool));
}
function outputLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error('CONTEXT_PREPARATION_OUTPUT_LIMIT_INVALID');
  return value;
}
function authorizationOf(tool: AgentTool): ToolAuthorization {
  if (!tool?.name || typeof tool.execute !== 'function')
    throw new Error('CONTEXT_AUTHORIZED_TOOLS_INVALID');
  return {
    tool,
    descriptorHash: descriptorHash(tool),
    execute: tool.execute,
    prepareArguments: tool.prepareArguments,
    executionResource: tool.executionResource,
    executionMode: tool.executionMode,
    replay: tool.replay,
    subtoolsHash: tool.subtools ? contextHash(tool.subtools) : null,
    auditMetadataHash: tool.auditMetadata ? contextHash(tool.auditMetadata) : null,
  };
}
function sameAuthorization(left: ToolAuthorization, right: ToolAuthorization): boolean {
  return (
    left.tool === right.tool &&
    left.descriptorHash === right.descriptorHash &&
    left.execute === right.execute &&
    left.prepareArguments === right.prepareArguments &&
    left.executionResource === right.executionResource &&
    left.executionMode === right.executionMode &&
    left.replay === right.replay &&
    left.subtoolsHash === right.subtoolsHash &&
    left.auditMetadataHash === right.auditMetadataHash
  );
}
function freezeCaptured<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeCaptured(child);
    Object.freeze(value);
  }
  return value;
}
/**
 * Capture the authorized implementation and its original receiver before async reads.
 * Schema data is detached; live Host state and revocation flags are never frozen.
 */
export function captureAuthorizedTool(tool: AgentTool): AgentTool {
  const source = authorizationOf(tool);
  let parameters: AgentTool['parameters'];
  try {
    parameters = JSON.parse(
      JSON.stringify(tool.parameters, (_key, value: unknown) => {
        if (
          typeof value === 'function' ||
          typeof value === 'symbol' ||
          typeof value === 'bigint' ||
          (typeof value === 'number' && !Number.isFinite(value))
        )
          throw new Error('Non-JSON schema');
        return value;
      }),
    );
    if (!record(parameters)) throw new Error('Invalid schema');
  } catch {
    throw new Error('CONTEXT_AUTHORIZED_TOOL_SCHEMA_INVALID: ' + tool.name);
  }
  const assertSource = () => {
    if (!toolAuthorizationMatches(tool, source))
      throw new Error('CONTEXT_PREPARATION_TOOL_REVOKED: ' + source.tool.name);
  };
  const captured: AgentTool = {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters,
    ...(tool.auditMetadata
      ? { auditMetadata: JSON.parse(JSON.stringify(tool.auditMetadata)) }
      : {}),
    execute: async (id, args, signal, update, invokeTool) => {
      assertSource();
      return Reflect.apply(source.execute, tool, [id, args, signal, update, invokeTool]);
    },
    ...(source.prepareArguments
      ? {
          prepareArguments: (args: unknown) => {
            assertSource();
            return Reflect.apply(source.prepareArguments!, tool, [args]);
          },
        }
      : {}),
    ...(source.executionResource
      ? {
          executionResource: (args: unknown) => {
            assertSource();
            return Reflect.apply(source.executionResource!, tool, [args]);
          },
        }
      : {}),
    ...(source.executionMode ? { executionMode: source.executionMode } : {}),
    ...(tool.subtools ? { subtools: [...tool.subtools] } : {}),
    ...(source.replay ? { replay: source.replay } : {}),
  };
  const capturedAuthorization = authorizationOf(captured);
  if (
    capturedAuthorization.descriptorHash !== source.descriptorHash ||
    capturedAuthorization.auditMetadataHash !== source.auditMetadataHash
  )
    throw new Error('CONTEXT_AUTHORIZED_TOOL_SCHEMA_INVALID: ' + tool.name);
  freezeCaptured(captured);
  capturedTools.set(captured, { source, captured: capturedAuthorization });
  return captured;
}
export function captureToolAuthorizations(
  tools: readonly AgentTool[],
): Map<string, ToolAuthorization> {
  const authorized = new Map<string, ToolAuthorization>();
  for (const tool of tools) {
    if (!tool.name || authorized.has(tool.name) || typeof tool.execute !== 'function')
      throw new Error('CONTEXT_AUTHORIZED_TOOLS_INVALID');
    authorized.set(tool.name, authorizationOf(tool));
  }
  return authorized;
}
export function toolAuthorizationMatches(
  tool: AgentTool,
  authorization: ToolAuthorization,
): boolean {
  if (tool !== authorization.tool) return false;
  const currentMatches =
    tool.execute === authorization.execute &&
    tool.prepareArguments === authorization.prepareArguments &&
    tool.executionResource === authorization.executionResource &&
    tool.executionMode === authorization.executionMode &&
    tool.replay === authorization.replay &&
    (tool.subtools ? contextHash(tool.subtools) : null) === authorization.subtoolsHash &&
    descriptorHash(tool) === authorization.descriptorHash &&
    (tool.auditMetadata ? contextHash(tool.auditMetadata) : null) ===
      authorization.auditMetadataHash;
  if (!currentMatches) return false;
  const provenance = capturedTools.get(tool);
  return !provenance || toolAuthorizationMatches(provenance.source.tool, provenance.source);
}
function candidateMatches(candidate: AgentTool, authorization: ToolAuthorization): boolean {
  if (candidate === authorization.tool) return toolAuthorizationMatches(candidate, authorization);
  const provenance = capturedTools.get(candidate);
  return Boolean(
    provenance &&
    sameAuthorization(provenance.source, authorization) &&
    toolAuthorizationMatches(candidate, provenance.captured),
  );
}
function validContent(part: unknown, role: Message['role']): boolean {
  if (!record(part)) return false;
  if (part.type === 'text') return typeof part.text === 'string';
  if (part.type === 'image')
    return role !== 'assistant' && typeof part.data === 'string' && text(part.mimeType);
  if (part.type === 'thinking') return role === 'assistant' && typeof part.thinking === 'string';
  return (
    part.type === 'toolCall' &&
    role === 'assistant' &&
    text(part.id) &&
    text(part.name) &&
    record(part.arguments)
  );
}
function validMessage(message: unknown): message is Message {
  if (!record(message) || !Number.isFinite(message.timestamp)) return false;
  if (message.role === 'user')
    return (
      typeof message.content === 'string' ||
      (Array.isArray(message.content) &&
        message.content.every((part) => validContent(part, 'user')))
    );
  if (message.role !== 'assistant' && message.role !== 'toolResult') return false;
  if (
    !Array.isArray(message.content) ||
    !message.content.every((part) => validContent(part, message.role as Message['role']))
  )
    return false;
  if (message.role === 'toolResult')
    return (
      text(message.toolCallId) && text(message.toolName) && typeof message.isError === 'boolean'
    );
  return (
    text(message.api) &&
    text(message.provider) &&
    text(message.model) &&
    record(message.usage) &&
    ['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred'].includes(
      String(message.stopReason),
    )
  );
}
/** Refuse malformed projections before a model request; raw transcript is never rewritten here. */
export function readPreparedModelContext(value: unknown): Context {
  if (
    !record(value) ||
    (value.systemPrompt !== undefined && typeof value.systemPrompt !== 'string') ||
    !Array.isArray(value.messages) ||
    !value.messages.every(validMessage) ||
    (value.tools !== undefined && !Array.isArray(value.tools))
  )
    throw new Error('CONTEXT_PREPARATION_INVALID');
  const descriptors = (value.tools ?? []) as unknown[];
  for (const descriptor of descriptors)
    if (
      !record(descriptor) ||
      !text(descriptor.name) ||
      typeof descriptor.description !== 'string' ||
      !record(descriptor.parameters)
    )
      throw new Error('CONTEXT_PREPARATION_TOOLS_INVALID');
  return {
    ...(value.systemPrompt !== undefined ? { systemPrompt: value.systemPrompt as string } : {}),
    messages: structuredClone(value.messages as Message[]),
    tools: descriptors.map((descriptor) => ({
      ...toolDescriptor(descriptor as Tool),
      parameters: structuredClone((descriptor as Tool).parameters),
    })),
  };
}
/** Rebind a selected subset to the exact authority captured before asynchronous preparation. */
export function bindPreparedAgentRequest(
  prepared: PreparedAgentRequest,
  authorized: ReadonlyMap<string, ToolAuthorization>,
): PreparedAgentRequest {
  if (!record(prepared)) throw new Error('CONTEXT_PREPARATION_INVALID');
  const context = readPreparedModelContext(prepared.context);
  const maxOutputTokens = outputLimit(prepared.maxOutputTokens);
  if (!Array.isArray(prepared.tools)) throw new Error('CONTEXT_PREPARATION_TOOLS_INVALID');
  const handlers = new Map<string, AgentTool>();
  for (const candidate of prepared.tools) {
    if (!candidate || typeof candidate.name !== 'string')
      throw new Error('CONTEXT_PREPARATION_TOOLS_INVALID');
    const authorization = authorized.get(candidate.name);
    if (
      !authorization ||
      handlers.has(candidate.name) ||
      !toolAuthorizationMatches(authorization.tool, authorization) ||
      !candidateMatches(candidate, authorization)
    )
      throw new Error('CONTEXT_PREPARATION_TOOL_UNAUTHORIZED: ' + candidate.name);
    handlers.set(candidate.name, authorization.tool);
  }
  const seen = new Set<string>();
  const tools = (context.tools ?? []).map((descriptor) => {
    const handler = handlers.get(descriptor.name);
    const authorization = authorized.get(descriptor.name);
    if (
      !handler ||
      !authorization ||
      seen.has(descriptor.name) ||
      descriptorHash(descriptor) !== authorization.descriptorHash
    )
      throw new Error('CONTEXT_PREPARATION_TOOL_UNAUTHORIZED: ' + descriptor.name);
    seen.add(descriptor.name);
    return handler;
  });
  if (seen.size !== handlers.size) throw new Error('CONTEXT_PREPARATION_TOOL_SET_MISMATCH');
  return {
    context,
    tools,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(prepared.manifest !== undefined ? { manifest: prepared.manifest } : {}),
    ...(prepared.snapshot !== undefined ? { snapshot: prepared.snapshot } : {}),
  };
}
/** Public Host transport serializer. Only descriptors, never closures, enter its payload. */
export function serializePreparedAgentRequest(
  prepared: PreparedAgentRequest,
): PreparedAgentRequestWire {
  const context = readPreparedModelContext(prepared.context);
  const maxOutputTokens = outputLimit(prepared.maxOutputTokens);
  const toolNames = prepared.tools.map((tool) => tool.name);
  const descriptors = context.tools ?? [];
  if (
    toolNames.length !== descriptors.length ||
    toolNames.some((name, index) => name !== descriptors[index]?.name)
  )
    throw new Error('CONTEXT_PREPARATION_TOOL_SET_MISMATCH');
  return JSON.parse(
    JSON.stringify({
      preparationProtocol: 1,
      context,
      toolNames,
      toolSchemaHash: toolsFingerprint(descriptors),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(prepared.manifest !== undefined ? { manifest: prepared.manifest } : {}),
      ...(prepared.snapshot !== undefined ? { snapshot: prepared.snapshot } : {}),
    }),
  );
}
/** A remote projection selects only handlers already bound by the receiver's Host tools port. */
export function bindPreparedAgentRequestWire(
  value: unknown,
  authorized: ReadonlyMap<string, ToolAuthorization>,
): PreparedAgentRequest {
  if (
    !record(value) ||
    value.preparationProtocol !== 1 ||
    !Array.isArray(value.toolNames) ||
    !value.toolNames.every(text) ||
    typeof value.toolSchemaHash !== 'string'
  )
    throw new Error('CONTEXT_PREPARATION_PROTOCOL_INVALID');
  const context = readPreparedModelContext(value.context),
    descriptors = context.tools ?? [];
  const maxOutputTokens = outputLimit(value.maxOutputTokens);
  if (
    value.toolSchemaHash !== toolsFingerprint(descriptors) ||
    value.toolNames.length !== descriptors.length ||
    value.toolNames.some((name, index) => name !== descriptors[index]?.name)
  )
    throw new Error('CONTEXT_PREPARATION_TOOL_SET_MISMATCH');
  const tools = value.toolNames.map((name) => {
    const binding = authorized.get(name);
    if (!binding) throw new Error('CONTEXT_PREPARATION_TOOL_UNAUTHORIZED: ' + name);
    return binding.tool;
  });
  return bindPreparedAgentRequest(
    { context, tools, maxOutputTokens, manifest: value.manifest, snapshot: value.snapshot },
    authorized,
  );
}
