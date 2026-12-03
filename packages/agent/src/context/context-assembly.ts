import type { AgentMessage, AgentTool } from '../core/protocol';
import type {
  ContextContribution,
  ContextManifestEntry,
  ContextSource,
} from '../contracts/context';
import type { Tool } from '../model/native/types';
import { contextHash, toolsFingerprint } from './fingerprint';

export interface ContextContributionMetadata {
  source?: ContextSource;
  providerId?: string;
  providerOrder?: number;
}
export type SourcedContextContribution = ContextContribution & ContextContributionMetadata;
export type InlineContextContribution = SourcedContextContribution;
export interface ContextAssemblySource {
  providerId: string;
  source: ContextSource;
  order: number;
  adapterVersion?: number;
  revision: string;
  contributions: readonly ContextContribution[];
}
export interface PreparedContextSource {
  providerId: string;
  source: ContextSource;
  adapterVersion?: number;
  revision: string;
  contributionIds: string[];
}
export class ContextPreparationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ContextPreparationError';
  }
}
function fail(code: string, message: string): never {
  throw new ContextPreparationError(code, message);
}
const trusted = (source: ContextSource) => ['framework', 'host', 'plugin'].includes(source.trust);
export function validateContextSource(source: ContextSource): void {
  if (
    !source ||
    typeof source.id !== 'string' ||
    !source.id.trim() ||
    !['framework', 'host', 'plugin', 'user', 'untrusted'].includes(source.trust) ||
    !(typeof source.version === 'string'
      ? source.version.trim().length > 0
      : typeof source.version === 'number' && Number.isFinite(source.version)) ||
    (source.uri !== undefined &&
      (typeof source.uri !== 'string' || !source.uri.trim() || source.uri.includes('\0'))) ||
    (source.contentHash !== undefined && !/^[a-f0-9]{64}$/.test(source.contentHash))
  )
    fail('CONTEXT_SOURCE_INVALID', 'A context contribution has an invalid source identity.');
}
/** New Context wire payloads use JSON semantics; historical hash algorithms remain unchanged. */
export function contextWireData<T>(value: T, label = 'context data'): T {
  try {
    const encoded = JSON.stringify(value, (_key, item: unknown) => {
      if (
        typeof item === 'function' ||
        typeof item === 'symbol' ||
        typeof item === 'bigint' ||
        (typeof item === 'number' && !Number.isFinite(item))
      )
        throw new Error('Non-JSON value');
      return item;
    });
    if (encoded === undefined) throw new Error('Missing JSON value');
    return JSON.parse(encoded) as T;
  } catch {
    return fail('CONTEXT_WIRE_DATA_INVALID', `Cannot seal ${label} as Context wire data.`);
  }
}
function clean(contribution: ContextContribution): ContextContribution {
  if (
    !contribution ||
    typeof contribution.id !== 'string' ||
    !contribution.id.trim() ||
    (contribution.order !== undefined && !Number.isFinite(contribution.order))
  )
    fail(
      'CONTEXT_CONTRIBUTION_INVALID',
      'A context contribution requires a stable identity and finite order.',
    );
  const header = {
    id: contribution.id,
    ...(contribution.order !== undefined ? { order: contribution.order } : {}),
  };
  if (contribution.kind === 'instruction' && typeof contribution.text === 'string')
    return { ...header, kind: 'instruction', text: contribution.text };
  if (contribution.kind === 'messages' && Array.isArray(contribution.messages))
    return {
      ...header,
      kind: 'messages',
      messages: contextWireData(contribution.messages, 'contributed messages'),
    };
  if (contribution.kind === 'tools' && Array.isArray(contribution.tools))
    return { ...header, kind: 'tools', tools: contribution.tools.map(toolDescriptor) };
  return fail('CONTEXT_CONTRIBUTION_INVALID', `Invalid context contribution: ${contribution.id}`);
}
export function toolDescriptor(
  tool: Pick<AgentTool, 'name' | 'description' | 'parameters'> | Tool,
): Tool {
  if (
    !tool ||
    typeof tool.name !== 'string' ||
    !tool.name.trim() ||
    typeof tool.description !== 'string' ||
    !tool.parameters ||
    typeof tool.parameters !== 'object'
  )
    fail('CONTEXT_TOOL_INVALID', 'A model tool requires a name, description and JSON schema.');
  try {
    return {
      name: tool.name,
      description: tool.description,
      parameters: contextWireData(tool.parameters, 'tool schema'),
    };
  } catch {
    return fail('CONTEXT_TOOL_INVALID', `Tool schema cannot be serialized: ${tool.name}`);
  }
}
export function inlineContextSources(
  contributions: readonly InlineContextContribution[],
): ContextAssemblySource[] {
  const groups = new Map<
    string,
    { source: ContextSource; order: number; contributions: ContextContribution[] }
  >();
  for (const input of contributions) {
    const source = contextWireData<ContextSource>(
      input.source ?? { id: 'miao.inline.untrusted', version: 1, trust: 'untrusted' },
      'contribution source',
    );
    validateContextSource(source);
    const providerId = input.providerId ?? source.id;
    const order = input.providerOrder ?? 0;
    if (!providerId.trim() || !Number.isFinite(order))
      fail('CONTEXT_SOURCE_INVALID', 'A context provider requires a stable identity and order.');
    const group = groups.get(providerId);
    if (group && (contextHash(group.source) !== contextHash(source) || group.order !== order))
      fail(
        'CONTEXT_SOURCE_CONFLICT',
        `Conflicting source declarations for provider: ${providerId}`,
      );
    if (group) group.contributions.push(clean(input));
    else groups.set(providerId, { source, order, contributions: [clean(input)] });
  }
  return [...groups].map(([providerId, group]) => {
    const contributions = [...group.contributions].sort(
      (left, right) => (left.order ?? 0) - (right.order ?? 0) || left.id.localeCompare(right.id),
    );
    return {
      providerId,
      ...group,
      contributions,
      revision: contextHash({ source: group.source, contributions }),
    };
  });
}
function boundary(source: ContextSource, id: string): string {
  return `[Context source ${JSON.stringify({ id: source.id, version: source.version, trust: source.trust, contribution: id })}]`;
}

/** Reference history must not invent an unresolved or unmatched tool execution. */
export function assertContextToolPairs(messages: readonly AgentMessage[]): void {
  const pending = new Map<string, string>();
  for (const message of messages) {
    if (!message || typeof message !== 'object')
      fail('CONTEXT_MESSAGE_INVALID', 'A context message must be an object.');
    if (pending.size && message.role !== 'toolResult')
      fail(
        'CONTEXT_TOOL_PAIR_INVALID',
        'Unsettled tool calls must receive their results before another context message.',
      );
    if (message.role === 'assistant' && !Array.isArray(message.content))
      fail('CONTEXT_MESSAGE_INVALID', 'An assistant message requires content blocks.');
    if (message.role === 'assistant')
      for (const part of message.content) {
        if (!part || typeof part !== 'object')
          fail('CONTEXT_MESSAGE_INVALID', 'An assistant content block must be an object.');
        if (part.type !== 'toolCall') continue;
        if (
          typeof part.id !== 'string' ||
          !part.id.trim() ||
          typeof part.name !== 'string' ||
          !part.name.trim() ||
          pending.has(part.id)
        )
          fail('CONTEXT_TOOL_PAIR_INVALID', 'Pending context tool-call identities must be unique.');
        pending.set(part.id, part.name);
      }
    if (message.role === 'toolResult') {
      if (
        typeof message.toolCallId !== 'string' ||
        typeof message.toolName !== 'string' ||
        !pending.has(message.toolCallId) ||
        pending.get(message.toolCallId) !== message.toolName
      )
        fail(
          'CONTEXT_TOOL_PAIR_INVALID',
          'A context tool result has no matching pending call and tool name.',
        );
      pending.delete(message.toolCallId);
    }
  }
  if (pending.size)
    fail('CONTEXT_TOOL_PAIR_PENDING', 'A model request cannot include unresolved tool calls.');
}

/** Pure assembly shared by registered and inline contributions. No tool handlers are installed here. */
export function assembleContext(input: {
  systemPrompt?: string;
  tools: readonly AgentTool[];
  authorizedTools?: readonly AgentTool[];
  sources: readonly ContextAssemblySource[];
}) {
  const authorized = new Map<string, AgentTool>();
  for (const tool of input.authorizedTools ?? input.tools) {
    if (authorized.has(tool.name) || typeof tool.execute !== 'function')
      fail('CONTEXT_TOOL_BINDING_INVALID', `Invalid or duplicate authorized tool: ${tool.name}`);
    toolDescriptor(tool);
    authorized.set(tool.name, tool);
  }
  const inventory = new Map<string, Tool>();
  const addTool = (descriptor: Tool) => {
    const binding = authorized.get(descriptor.name);
    if (!binding || toolsFingerprint([binding]) !== toolsFingerprint([descriptor]))
      fail(
        'CONTEXT_TOOL_BINDING_MISMATCH',
        `No matching authorized handler for context tool: ${descriptor.name}`,
      );
    const existing = inventory.get(descriptor.name);
    if (existing && toolsFingerprint([existing]) !== toolsFingerprint([descriptor]))
      fail('CONTEXT_TOOL_CONFLICT', `Conflicting model tool definitions: ${descriptor.name}`);
    // Referencing the same authorized descriptor is idempotent; defining a different one is rejected.
    inventory.set(descriptor.name, descriptor);
  };
  const baseNames = new Set<string>();
  for (const tool of input.tools) {
    if (baseNames.has(tool.name))
      fail('CONTEXT_TOOL_CONFLICT', `Duplicate base tool: ${tool.name}`);
    baseNames.add(tool.name);
    addTool(toolDescriptor(tool));
  }
  const system = input.systemPrompt ? [input.systemPrompt] : [];
  const messages: AgentMessage[] = [];
  const manifest: ContextManifestEntry[] = [];
  const sources: PreparedContextSource[] = [];
  const ids = new Set<string>();
  const providerIds = new Set<string>();
  const baseContributions: ContextContribution[] = [];
  if (input.systemPrompt)
    baseContributions.push({
      id: 'miao.request.instructions',
      kind: 'instruction',
      text: input.systemPrompt,
    });
  if (input.tools.length)
    baseContributions.push({
      id: 'miao.request.tools',
      kind: 'tools',
      tools: input.tools.map(toolDescriptor),
    });
  if (baseContributions.length) {
    const source: ContextSource = {
      id: 'miao.request',
      version: 1,
      trust: 'host',
      contentHash: contextHash(baseContributions),
    };
    providerIds.add('miao.request');
    sources.push({
      providerId: 'miao.request',
      source,
      revision: contextHash({ source, contributions: baseContributions }),
      contributionIds: baseContributions.map((contribution) => contribution.id),
    });
    for (const contribution of baseContributions) {
      ids.add(contribution.id);
      manifest.push({
        providerId: 'miao.request',
        source,
        id: contribution.id,
        kind: contribution.kind,
        contentHash: contextHash(contribution),
      });
    }
  }
  const sorted = [...input.sources].sort(
    (left, right) => left.order - right.order || left.providerId.localeCompare(right.providerId),
  );
  for (const provider of sorted) {
    const normalizedSource = contextWireData(provider.source, 'provider source');
    validateContextSource(normalizedSource);
    if (
      typeof provider.providerId !== 'string' ||
      !provider.providerId.trim() ||
      !Number.isFinite(provider.order) ||
      typeof provider.revision !== 'string' ||
      !provider.revision
    )
      fail(
        'CONTEXT_SOURCE_INVALID',
        'A context provider requires a stable identity, order and revision.',
      );
    if (providerIds.has(provider.providerId))
      fail('CONTEXT_SOURCE_CONFLICT', `Duplicate context provider: ${provider.providerId}`);
    providerIds.add(provider.providerId);
    const contributions = provider.contributions
      .map(clean)
      .sort(
        (left, right) => (left.order ?? 0) - (right.order ?? 0) || left.id.localeCompare(right.id),
      );
    sources.push({
      providerId: provider.providerId,
      source: normalizedSource,
      revision: provider.revision,
      ...(provider.adapterVersion !== undefined ? { adapterVersion: provider.adapterVersion } : {}),
      contributionIds: contributions.map((value) => value.id),
    });
    for (const contribution of contributions) {
      if (ids.has(contribution.id))
        fail('CONTEXT_CONTRIBUTION_CONFLICT', `Duplicate context contribution: ${contribution.id}`);
      ids.add(contribution.id);
      manifest.push({
        providerId: provider.providerId,
        source: normalizedSource,
        id: contribution.id,
        kind: contribution.kind,
        contentHash: contextHash(contribution),
      });
      if (contribution.kind === 'instruction') {
        const text = `${boundary(normalizedSource, contribution.id)}\n${contribution.text}`;
        if (trusted(normalizedSource)) system.push(text);
        else messages.push({ role: 'user', content: [{ type: 'text', text }], timestamp: 0 });
      } else if (contribution.kind === 'messages') {
        if (
          !trusted(normalizedSource) &&
          contribution.messages.some((message) => message.role !== 'user')
        )
          fail(
            'CONTEXT_SOURCE_TRUST_VIOLATION',
            'Untrusted context can contribute user data, not execution or assistant records.',
          );
        assertContextToolPairs(contribution.messages);
        if (contribution.messages.length)
          messages.push(
            {
              role: 'user',
              content: [{ type: 'text', text: boundary(normalizedSource, contribution.id) }],
              timestamp: 0,
            },
            ...contribution.messages,
          );
      } else {
        if (!trusted(normalizedSource))
          fail(
            'CONTEXT_SOURCE_TRUST_VIOLATION',
            'An untrusted context source cannot contribute tool definitions.',
          );
        const names = new Set<string>();
        for (const tool of contribution.tools) {
          if (names.has(tool.name))
            fail('CONTEXT_TOOL_CONFLICT', `Duplicate contributed tool: ${tool.name}`);
          names.add(tool.name);
          addTool(tool);
        }
      }
    }
  }
  const descriptors = [...inventory.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  const systemPrompt = system.join('\n\n');
  return {
    systemPrompt,
    messages,
    descriptors,
    tools: descriptors.map((tool) => authorized.get(tool.name)!),
    manifest,
    sources,
    systemHash: contextHash(systemPrompt),
    toolSchemaHash: toolsFingerprint(descriptors),
    sourceHash: contextHash({ sources, manifest }),
    sourceVersionHash: contextHash(
      sources.map(({ providerId, source, adapterVersion }) => ({
        providerId,
        adapterVersion,
        source: { id: source.id, version: source.version, trust: source.trust, uri: source.uri },
      })),
    ),
  };
}
