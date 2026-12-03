import { IsSchema, type Static, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import type {
  PluginEvent,
  PluginEventAction,
  PluginEventDescriptor,
} from '../contracts/plugin-events';
import type {
  PluginAction,
  PluginBindings,
  PluginCallContext,
  PluginContextAction,
  PluginContextDescriptor,
  PluginManifest,
  PluginToolDescriptor,
  PluginToolResult,
} from '../contracts/plugin';

export interface ExtensionToolDefinition<Parameters extends TSchema = TSchema> extends Omit<
  PluginToolDescriptor,
  'actionRef' | 'schemaVersion' | 'parameters'
> {
  parameters: Parameters;
  actionRef?: string;
  schemaVersion?: string;
  execute: (args: Static<Parameters>, context: PluginCallContext) => Promise<PluginToolResult>;
}
export interface ExtensionContextDefinition extends Omit<PluginContextDescriptor, 'actionRef'> {
  actionRef?: string;
  read: PluginContextAction;
}
export type ExtensionEventOf<Type extends PluginEvent['type']> = PluginEvent extends infer Event
  ? Event extends { type: infer Kind }
    ? Type extends Kind
      ? Event & { type: Type }
      : never
    : never
  : never;
export type ExtensionEventHandler<Type extends PluginEvent['type']> = (
  event: ExtensionEventOf<Type>,
  context: PluginCallContext,
) => ReturnType<PluginEventAction>;
export interface ExtensionEventOptions {
  id?: string;
  order?: number;
  toolNames?: readonly string[];
}
/** Registration sugar only; PluginRuntime owns admission, authorization and lifecycle. */
export interface ExtensionAPI {
  registerTool<Parameters extends TSchema>(tool: ExtensionToolDefinition<Parameters>): void;
  registerContext(context: ExtensionContextDefinition): void;
  on<Type extends PluginEvent['type']>(
    event: Type,
    handler: ExtensionEventHandler<Type>,
    options?: ExtensionEventOptions,
  ): void;
}
export type ExtensionOptions = Omit<
  PluginManifest,
  'protocol' | 'implementationHash' | 'tools' | 'contexts' | 'events'
>;
export interface CompiledExtension {
  manifest: PluginManifest;
  bindings: PluginBindings;
}

const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const eventTypes = new Set<PluginEvent['type']>([
  'agent_start',
  'agent_end',
  'turn_start',
  'turn_end',
  'message_start',
  'message_end',
  'message_update',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'before_tool_call',
]);
const reserved = new Set(['exec', 'file_read', 'file_write', 'file_edit']);
function jsonCopy<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, item: unknown) => {
      if (
        typeof item === 'function' ||
        typeof item === 'symbol' ||
        typeof item === 'bigint' ||
        (typeof item === 'number' && !Number.isFinite(item))
      )
        throw new Error('EXTENSION_MANIFEST_NOT_JSON');
      return item;
    }),
  );
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}
function validResult(result: PluginToolResult): boolean {
  return (
    !!result &&
    Array.isArray(result.content) &&
    Object.hasOwn(result, 'details') &&
    (result.terminate === undefined || typeof result.terminate === 'boolean') &&
    result.content.every(
      (item) =>
        item &&
        ((item.type === 'text' && typeof item.text === 'string') ||
          (item.type === 'image' && typeof item.data === 'string' && nonempty(item.mimeType))),
    )
  );
}

/** Compile trusted extension callbacks into the existing plugin loading contract. */
export async function createExtension(
  options: ExtensionOptions,
  extend: (api: ExtensionAPI) => void | Promise<void>,
): Promise<CompiledExtension> {
  if (
    !options ||
    !identifier(options.id) ||
    !nonempty(options.version) ||
    typeof extend !== 'function' ||
    (options.capabilities !== undefined &&
      (!Array.isArray(options.capabilities) || !options.capabilities.every(identifier))) ||
    (options.dependencies !== undefined &&
      (!options.dependencies ||
        Array.isArray(options.dependencies) ||
        Object.entries(options.dependencies).some(
          ([id, version]) => !identifier(id) || id === options.id || !nonempty(version),
        )))
  )
    throw new Error('EXTENSION_OPTIONS_INVALID');
  const metadata = jsonCopy(options);
  const tools: PluginToolDescriptor[] = [],
    contexts: PluginContextDescriptor[] = [];
  const actions: Record<string, PluginAction> = Object.create(null);
  const events: PluginEventDescriptor[] = [];
  const listeners: Record<string, PluginEventAction> = Object.create(null);
  const readers: Record<string, PluginContextAction> = Object.create(null);
  let open = true;
  const assertOpen = () => {
    if (!open) throw new Error('EXTENSION_REGISTRATION_CLOSED');
  };
  const api: ExtensionAPI = Object.freeze({
    on<Type extends PluginEvent['type']>(
      event: Type,
      handler: ExtensionEventHandler<Type>,
      options: ExtensionEventOptions = {},
    ) {
      assertOpen();
      if (
        !eventTypes.has(event) ||
        typeof handler !== 'function' ||
        !options ||
        (options.id !== undefined && !identifier(options.id)) ||
        (options.order !== undefined && !Number.isFinite(options.order)) ||
        (options.toolNames !== undefined &&
          (![
            'before_tool_call',
            'tool_execution_start',
            'tool_execution_update',
            'tool_execution_end',
          ].includes(event) ||
            !Array.isArray(options.toolNames) ||
            options.toolNames.length === 0 ||
            options.toolNames.some((name) => !identifier(name))))
      )
        throw new Error('EXTENSION_EVENT_INVALID');
      const id = options.id ?? `event-${events.length + 1}`;
      if (events.some((listener) => listener.id === id))
        throw new Error('EXTENSION_EVENT_DUPLICATE');
      events.push(
        freeze({
          id,
          event,
          actionRef: id,
          ...(options.order === undefined ? {} : { order: options.order }),
          ...(options.toolNames ? { toolNames: [...options.toolNames] } : {}),
        }),
      );
      listeners[id] = async (payload, context) => {
        const result = await handler(payload as ExtensionEventOf<Type>, context);
        // Only explicit blocking has policy meaning. Observation results cannot alter execution.
        if (event === 'before_tool_call' && result?.block === true)
          return {
            block: true,
            ...(typeof result.reason === 'string' ? { reason: result.reason } : {}),
            ...(result.terminate === true ? { terminate: true } : {}),
          };
      };
    },
    registerTool<Parameters extends TSchema>(tool: ExtensionToolDefinition<Parameters>) {
      assertOpen();
      if (
        !tool ||
        !identifier(tool.name) ||
        reserved.has(tool.name) ||
        !nonempty(tool.description) ||
        !IsSchema(tool.parameters) ||
        (tool.resultSchema !== undefined && !IsSchema(tool.resultSchema)) ||
        (tool.resultSchemaId !== undefined && !identifier(tool.resultSchemaId)) ||
        (tool.resultVersion !== undefined &&
          (!Number.isSafeInteger(tool.resultVersion) || tool.resultVersion < 1)) ||
        (tool.effect !== undefined && !['read', 'write', 'unknown'].includes(tool.effect)) ||
        typeof tool.execute !== 'function' ||
        (tool.schemaVersion !== undefined && !nonempty(tool.schemaVersion)) ||
        (tool.executionMode !== undefined &&
          !['parallel', 'sequential'].includes(tool.executionMode)) ||
        (tool.replay !== undefined && !['safe', 'never'].includes(tool.replay))
      )
        throw new Error('EXTENSION_TOOL_INVALID');
      const actionRef = tool.actionRef === undefined ? tool.name : tool.actionRef;
      if (!identifier(actionRef)) throw new Error('EXTENSION_ACTION_REF_INVALID');
      if (tools.some((item) => item.name === tool.name) || Object.hasOwn(actions, actionRef))
        throw new Error('EXTENSION_TOOL_DUPLICATE');
      const { execute, ...input } = tool;
      const descriptor = freeze(
        jsonCopy({ ...input, actionRef, schemaVersion: tool.schemaVersion ?? '1' }),
      );
      // Capture descriptors and handlers at registration; caller mutation cannot change the compiled plugin.
      actions[actionRef] = async (args, context) => {
        if (!Check(descriptor.parameters, args)) throw new Error('PLUGIN_ARGUMENTS_INVALID');
        const result = await execute(args as Static<Parameters>, context);
        // Handler failures retain their original error and unknown effect; cancellation does not erase a result.
        if (
          !validResult(result) ||
          (descriptor.resultSchema && !Check(descriptor.resultSchema, result.details))
        )
          throw new Error('PLUGIN_RESULT_INVALID');
        return result;
      };
      tools.push(descriptor);
    },
    registerContext(provider: ExtensionContextDefinition) {
      assertOpen();
      if (
        !provider ||
        !identifier(provider.id) ||
        typeof provider.read !== 'function' ||
        (provider.order !== undefined && !Number.isFinite(provider.order))
      )
        throw new Error('EXTENSION_CONTEXT_INVALID');
      const actionRef = provider.actionRef === undefined ? provider.id : provider.actionRef;
      if (!identifier(actionRef)) throw new Error('EXTENSION_ACTION_REF_INVALID');
      if (contexts.some((item) => item.id === provider.id) || Object.hasOwn(readers, actionRef))
        throw new Error('EXTENSION_CONTEXT_DUPLICATE');
      const { read, ...input } = provider;
      contexts.push(freeze(jsonCopy({ ...input, actionRef })));
      readers[actionRef] = read;
    },
  });
  try {
    await extend(api);
  } finally {
    open = false;
  }
  return {
    manifest: freeze({ ...metadata, protocol: 1, tools, contexts, events }),
    bindings: Object.freeze({
      actions: Object.freeze(actions),
      contexts: Object.freeze(readers),
      events: Object.freeze(listeners),
    }),
  };
}
