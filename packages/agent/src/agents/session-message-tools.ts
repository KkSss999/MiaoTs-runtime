import { AgentRuntimeAdmissionError } from '../errors/agent-errors';
import { Type } from '../model/native/index';
import type { AgentTool } from '../core';

export interface SessionMessageToolSession {
  id: string;
  agentId: string | null;
  workspaceId: string;
}

/** Both directions of the parent/child conversation use the recipient's input channel. The
 * sender is the verified current session; arguments cannot name a Session, Agent,
 * Workspace or Store, so a Miao can only talk to the Task relatives the Runtime resolves for it. */
export function createMessageParentTool(input: {
  session: SessionMessageToolSession;
  send(request: {
    sessionId: string;
    requestId: string;
    text: string;
    expectReply: boolean;
  }): Promise<{ delivered: true; expectReply: boolean }>;
}): AgentTool {
  return {
    name: 'agent_message_parent',
    label: '给上级发消息',
    description:
      'Message your registered parent from a temporary child session; you have no direct user or sibling channel. Use for progress, missing information, decisions or blockers. A working parent receives this as a steer at the next safe boundary; an idle parent starts a turn. delivered=true means accepted, not read or answered. With expectReply=true, end this turn and wait for the parent reply in this same session, then continue the existing work without replaying completed actions. With false, continue working. For the final result, give your final reply instead: the Host delivers it automatically to your parent.',
    parameters: Type.Object({
      text: Type.String({
        minLength: 1,
        maxLength: 20_000,
        description:
          'Concise progress or a specific question/blocker, with evidence and what answer is needed. Address your parent, not the user; do not duplicate your final result here.',
      }),
      expectReply: Type.Optional(
        Type.Boolean({
          description:
            'Default false: send and continue. Set true only if blocked on the parent answer; end this turn after sending and resume when the reply arrives.',
        }),
      ),
    }),
    executionMode: 'sequential',
    execute: async (requestId, raw) => {
      const value =
        raw && typeof raw === 'object' ? (raw as { text?: unknown; expectReply?: unknown }) : {};
      if (
        typeof value.text !== 'string' ||
        !value.text.trim() ||
        value.text.length > 20_000 ||
        (value.expectReply !== undefined && typeof value.expectReply !== 'boolean')
      )
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'text must be a non-empty message.',
          { reason: 'INVALID_ARGUMENT' },
        );
      if (!input.session.agentId)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The current session has no Miao identity.',
          { reason: 'TASK_OWNER_UNAVAILABLE' },
        );
      return result(
        await input.send({
          sessionId: input.session.id,
          requestId,
          text: value.text.trim(),
          expectReply: value.expectReply === true,
        }),
      );
    },
  };
}

export function createMessageTaskTool(input: {
  session: SessionMessageToolSession;
  send(request: {
    sessionId: string;
    requestId: string;
    taskId: string;
    text: string;
    mode: 'queue' | 'steer';
  }): Promise<{ delivered: true; applied: string }>;
}): AgentTool {
  return {
    name: 'agent_message_task',
    label: 'Message child agent',
    description:
      'Message a child registered to this parent conversation. Prefer its stable childId; a taskId from one of its rounds is also accepted. A working child receives a steer at the next safe boundary; an idle child starts a new round with its context. This does not interrupt a running tool. delivered=true confirms acceptance, not reading or completion; applied describes admission. An unloaded child cannot receive messages.',
    parameters: Type.Object({
      childId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            'Stable child Miao ID returned by discovery or creation; preferred over a work-round Task ID. Provide childId or taskId, not both.',
        }),
      ),
      taskId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            'Compatibility lookup using an actual Task ID of the same retained child, including a completed or stopped round. Never guess it.',
        }),
      ),
      text: Type.String({
        minLength: 1,
        maxLength: 20_000,
        description:
          'One concise addition, correction or answer to the child. Preserve the authorized objective and scope; avoid resending the entire original assignment.',
      }),
    }),
    executionMode: 'sequential',
    execute: async (requestId, raw) => {
      const value =
        raw && typeof raw === 'object'
          ? (raw as { childId?: unknown; taskId?: unknown; text?: unknown })
          : {};
      const target = value.childId ?? value.taskId;
      if (
        (value.childId !== undefined && value.taskId !== undefined) ||
        typeof target !== 'string' ||
        !target.trim() ||
        target.length > 200 ||
        typeof value.text !== 'string' ||
        !value.text.trim() ||
        value.text.length > 20_000
      )
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'Provide childId or taskId, and a non-empty text.',
          { reason: 'INVALID_ARGUMENT' },
        );
      if (!input.session.agentId)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The current session has no Miao identity.',
          { reason: 'TASK_OWNER_UNAVAILABLE' },
        );
      return result(
        await input.send({
          sessionId: input.session.id,
          requestId,
          taskId: target.trim(),
          text: value.text.trim(),
          mode: 'steer',
        }),
      );
    },
  };
}

function result(details: Record<string, unknown>): {
  content: Array<{ type: 'text'; text: string }>;
  details: Record<string, unknown>;
} {
  return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
}
