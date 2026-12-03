import type { PluginEventDescriptor, PluginEventAction } from './plugin-events';
import type { RunBinding } from './identity';
import type { ContextContribution } from './context';
import type { TSchema } from 'typebox';
import type { InvokeTool } from '../foundation/contracts/agent-protocol';
import type { CapabilityReference, EffectReceipt } from './capabilities';

export type PluginExecutionMode = 'parallel' | 'sequential';
export interface PluginToolResult {
  content: Array<
    { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
  >;
  details: unknown;
  terminate?: boolean;
}

export interface PluginToolDescriptor {
  name: string;
  description: string;
  parameters: TSchema;
  resultSchema?: TSchema;
  resultSchemaId?: string;
  resultVersion?: number;
  /** Unknown is conservative and is used when omitted. */
  effect?: 'read' | 'write' | 'unknown';
  actionRef: string;
  schemaVersion: string;
  executionMode?: PluginExecutionMode;
  subtools?: readonly string[];
  replay?: 'never' | 'safe';
}
export interface PluginContextDescriptor {
  id: string;
  actionRef: string;
  order?: number;
}
/** JSON data only. Handlers are bound separately by a trusted loader. */
export interface PluginManifest {
  protocol: 1;
  id: string;
  version: string;
  /** Optional source digest supplied by a trusted loader; version still defines compatibility. */
  implementationHash?: string;
  dependencies?: Readonly<Record<string, string>>;
  capabilities?: readonly string[];
  tools?: readonly PluginToolDescriptor[];
  contexts?: readonly PluginContextDescriptor[];
  events?: readonly PluginEventDescriptor[];
}
export interface PluginCallContext {
  plugin: Readonly<{ id: string; version: string }>;
  binding: Readonly<RunBinding>;
  generation: string | number;
  callId: string;
  capabilities: readonly Readonly<CapabilityReference>[];
  signal: AbortSignal;
  invokeTool?: InvokeTool;
  /** Present for a tool action; supplied by the runtime, never model arguments. */
  tool?: Readonly<{
    name: string;
    actionRef: string;
    schemaVersion: string;
    resultSchemaId: string;
    resultVersion: number;
    effectClass: 'read' | 'write' | 'unknown';
  }>;
}
/** Host authority validates its own business receipt and attests its dispatch boundary. */
export interface PluginEffectVerification {
  receipt: EffectReceipt;
  dispatch: 'not_dispatched' | 'dispatched';
}
export interface PluginEffectVerificationInput {
  readonly context: PluginCallContext;
  readonly receipt: unknown;
}
export type PluginAction = (args: unknown, context: PluginCallContext) => Promise<PluginToolResult>;
export type PluginContextAction = (
  context: PluginCallContext,
) => Promise<readonly ContextContribution[]>;
export interface PluginBindings {
  actions: Readonly<Record<string, PluginAction>>;
  contexts?: Readonly<Record<string, PluginContextAction>>;
  events?: Readonly<Record<string, PluginEventAction>>;
  activate?(signal: AbortSignal): Promise<void>;
  deactivate?(): Promise<void>;
  dispose?(): Promise<void>;
}
export interface PluginVersionPin {
  id: string;
  version: string;
  manifestHash: string;
}
/** Registration generation revokes process-local callbacks; it is not a durable version identity. */
export interface PluginAdoption extends PluginVersionPin {
  generation: number;
}
export interface PluginSnapshot extends PluginAdoption {
  state: 'registered' | 'active' | 'deactivating' | 'inactive' | 'disposed';
}
export interface PluginReplacement {
  adoption: PluginAdoption;
  cleanupError?: string;
}
