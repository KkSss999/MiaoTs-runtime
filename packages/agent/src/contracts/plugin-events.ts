import type {
  AgentEvent,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from '../foundation/contracts/agent-protocol';
import type { PluginCallContext } from './plugin';

export type PluginEvent = AgentEvent | { type: 'before_tool_call'; value: BeforeToolCallContext };
export interface PluginEventDescriptor {
  id: string;
  event: PluginEvent['type'];
  actionRef: string;
  /** Ascending order, then registration order, then manifest order. */
  order?: number;
  /** Optional dispatch filter for a tool lifecycle event, applied before authorization. */
  toolNames?: readonly string[];
}
/** Only before_tool_call interprets the return value; observations cannot replace execution results. */
export type PluginEventAction = (
  event: PluginEvent,
  context: PluginCallContext,
) => Promise<BeforeToolCallResult | void>;
export interface PluginEventDispatchResult {
  errors: Array<{ pluginId: string; listenerId: string; message: string }>;
}
