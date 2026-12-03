import type { AgentEvent } from '../core';
import type { AssistantMessage, TextContent } from '../model/native/index';
import { toMiaoUsage } from '../usage/usage';
import {
  classifyAgentError,
  safeAgentError,
  terminalTurnErrorCode,
  operationResultStatus,
  type MiaoAgentError,
  type MiaoAgentEvent,
} from '../foundation/contracts/index';

export interface AdapterContext {
  sessionId: string;
  runId: string;
  now: () => number;
  toolStartedAt: Map<string, number>;
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((part): part is TextContent => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

function toolDuration(ctx: AdapterContext, toolCallId: string): number {
  const startedAt = ctx.toolStartedAt.get(toolCallId);
  return startedAt === undefined ? 0 : Math.max(0, ctx.now() - startedAt);
}

/**
 * Translate Miao's `AgentEvent` into Miao's stable `MiaoAgentEvent` stream.
 *
 * This is the ONLY place that understands the execution event vocabulary; the Renderer
 * never sees execution-loop types.
 */
/** Normal tool-use turns carry no prose; malformed ones must stay visible. */
function isEmptyToolUseWithCall(message: AssistantMessage): boolean {
  const reason = String(message.stopReason ?? 'stop');
  if (reason !== 'toolUse' && reason !== 'tool_use') return false;
  return message.content.some((part) => part.type === 'toolCall');
}

/** A terminal response without a deliverable or cut off by the provider is not success. */
export function terminalResponseError(message: AssistantMessage): MiaoAgentError | undefined {
  const code = terminalTurnErrorCode(message);
  return code ? safeAgentError(code) : undefined;
}

export function adaptAgentEvent(event: AgentEvent, ctx: AdapterContext): MiaoAgentEvent[] {
  const base = { at: ctx.now(), sessionId: ctx.sessionId, runId: ctx.runId };

  switch (event.type) {
    case 'agent_start':
      return [{ type: 'agent-started', ...base }];

    case 'message_update': {
      const update = event.assistantMessageEvent;
      if (update.type === 'text_delta') {
        return [
          { type: 'text-delta', ...base, sentAt: event.message.timestamp, delta: update.delta },
        ];
      }
      if (update.type === 'thinking_delta') {
        return [{ type: 'thinking-delta', ...base, delta: update.delta }];
      }
      if (update.type === 'error') {
        return [
          {
            type: 'agent-failed',
            ...base,
            error: classifyAgentError(update.error.errorMessage ?? 'Provider error'),
          },
        ];
      }
      return [];
    }

    case 'message_end': {
      const message = event.message;
      if (message.role !== 'assistant') return [];
      const assistant = message as AssistantMessage;
      if (assistant.stopReason === 'error') {
        const error = classifyAgentError(assistant.errorMessage ?? 'Assistant turn failed');
        // An abort surfaces as an error turn; it is a user action, not a failure.
        if (error.code === 'ABORTED') return [{ type: 'agent-aborted', ...base }];
        return [{ type: 'agent-failed', ...base, error }];
      }
      if (assistant.stopReason === 'aborted') {
        return [{ type: 'agent-aborted', ...base }];
      }
      const text = assistantText(assistant);
      const details = {
        ...(assistant.usage ? { usage: toMiaoUsage(assistant.usage) } : {}),
        ...(assistant.stopReason ? { stopReason: String(assistant.stopReason) } : {}),
      };
      const terminalError = terminalResponseError(assistant);
      if (terminalError) {
        const events: MiaoAgentEvent[] = [];
        // Keep partial provider text in the transcript/checkpoint, but never let
        // the truncated turn look like a successful Harness result.
        if (assistant.stopReason === 'length' && text.trim()) {
          events.push({
            type: 'message-completed',
            ...base,
            sentAt: assistant.timestamp,
            role: 'assistant',
            text,
            ...details,
          });
        }
        events.push({ type: 'agent-failed', ...base, error: terminalError });
        return events;
      }
      // An assistant turn that says nothing used to produce no event at all, which made a run
      // that ended silently indistinguishable from one that never ended. A real tool-use turn
      // stays quiet, but a tool-use stop with no executable call is a malformed provider turn and
      // stays visible so the bounded recovery in MiaoAgent is auditable.
      if (!text && isEmptyToolUseWithCall(assistant)) return [];
      return [
        {
          type: 'message-completed',
          ...base,
          sentAt: assistant.timestamp,
          role: 'assistant',
          text,
          ...details,
        },
      ];
    }

    case 'turn_end': {
      if (event.message.role !== 'assistant') return [];
      const toolCallIds = event.toolResults.map((result) => result.toolCallId);
      return toolCallIds.length > 0 ? [{ type: 'tool-batch-completed', ...base, toolCallIds }] : [];
    }

    case 'tool_execution_start': {
      ctx.toolStartedAt.set(event.toolCallId, ctx.now());
      return [
        {
          type: 'tool-started',
          ...base,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        },
      ];
    }

    case 'tool_execution_update':
      return [
        {
          type: 'tool-progress',
          ...base,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          partial: event.partialResult,
        },
      ];

    case 'tool_execution_end': {
      const durationMs = toolDuration(ctx, event.toolCallId);
      ctx.toolStartedAt.delete(event.toolCallId);
      if (event.isError) {
        const raw = event.result as { content?: Array<{ text?: string }> } | undefined;
        const text = raw?.content?.map((part) => part.text ?? '').join('') ?? 'Tool failed';
        const failure = classifyAgentError(text);
        const projected = operationResultStatus(event.result, event.toolName);
        const resultStatus =
          projected === 'returned' || projected === 'committed' || projected === 'exited'
            ? 'failed'
            : projected;
        return [
          {
            type: 'tool-failed',
            ...base,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            error: {
              ...failure,
              ...(resultStatus ? { details: { ...failure.details, resultStatus } } : {}),
            },
            durationMs,
          },
        ];
      }
      return [
        {
          type: 'tool-completed',
          ...base,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          result: (event.result as { details?: unknown } | undefined)?.details ?? event.result,
          durationMs,
        },
      ];
    }

    default:
      return [];
  }
}
