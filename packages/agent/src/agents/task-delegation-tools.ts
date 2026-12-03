import { AgentRuntimeAdmissionError } from '../errors/agent-errors';
import { Type } from '../model/native/index';
import type { AgentTool } from '../core';
import type { HarnessTask } from '../foundation/contracts/index';

export interface TemporaryTaskDelegationSession {
  id: string;
  agentId: string | null;
  workspaceId: string;
}

export function createAgentTasksListTool(input: {
  session: TemporaryTaskDelegationSession;
  list(sessionId: string, includeUnloaded?: boolean): Promise<unknown[]>;
}): AgentTool {
  return {
    name: 'agent_tasks_list',
    label: 'List child work',
    description:
      'List children registered to this parent conversation, including user- or Host-created work. Returns childId, parentId, parentSessionId, sessionId, current taskId, kind, status, title, tools, toolsSource, toolsTaskId, toolsAssembledAt and unloaded. `tools` is the list that child was actually given, with the round it came from; `tools: null` with `toolsSource` "unknown" means the list is not available (for example after a restart), which is not the same as an empty list. Use childId to message the same child; taskId identifies a work round and can be null before work starts. A finished round does not unload the child. Set includeUnloaded to inspect retained history. Read-only.',
    parameters: Type.Object({
      includeUnloaded: Type.Optional(
        Type.Boolean({
          description:
            'Include explicitly unloaded children for history/result lookup. Defaults to false.',
        }),
      ),
    }),
    executionMode: 'sequential',
    execute: async (_callId, args) => {
      const includeUnloaded = (args as { includeUnloaded?: unknown } | undefined)?.includeUnloaded;
      if (includeUnloaded !== undefined && typeof includeUnloaded !== 'boolean')
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'includeUnloaded must be a boolean.',
        );
      if (!input.session.agentId)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The current session has no Miao identity.',
          { reason: 'TASK_OWNER_UNAVAILABLE' },
        );
      return result({
        children: await input.list(
          input.session.id,
          (args as { includeUnloaded?: boolean })?.includeUnloaded === true,
        ),
      });
    },
  };
}

export function createChildLifecycleTools(input: {
  session: TemporaryTaskDelegationSession;
  manage(action: 'stop' | 'unload', taskId: string, reason: string): Promise<unknown>;
}): AgentTool[] {
  return (['stop', 'unload'] as const).map((action) => ({
    name: `agent_${action}_task`,
    label: action === 'stop' ? 'Stop child work' : 'Unload child Miao',
    description:
      action === 'stop'
        ? 'Stop the current work of a child registered to this parent conversation. Use childId or a compatible taskId; an older taskId resolves to the same child current round. Preserves history, context, its input queue and uncertain effects; it does not unload the child. Later parent messages can start a fresh conversation round without replaying the stopped work. Use when the user requests stopping or the authorized goal no longer requires this work.'
        : 'Unload an ended child when its work and follow-up are no longer needed. Read and save needed results first. This releases the Agent instance and hides it from the current list while retaining conversation, results and audit history; the Host may also clean up eligible children. Active work must be stopped with agent_stop_task and unknown effects reconciled before unloading. Repeating an unload is safe. It does not delete files, browser identity, tabs or history.',
    parameters: Type.Object({
      childId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description: 'Stable child Miao ID; provide childId or taskId, not both.',
        }),
      ),
      taskId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description: 'Compatible work Task ID belonging to this child.',
        }),
      ),
      reason: Type.String({
        minLength: 1,
        maxLength: 2000,
        description: 'The user request or authorized decision motivating this action.',
      }),
    }),
    executionMode: 'sequential' as const,
    execute: async (_callId, raw) => {
      const args = raw as { childId?: unknown; taskId?: unknown; reason?: unknown } | undefined;
      const target = args?.childId ?? args?.taskId;
      if (
        (args?.childId !== undefined && args?.taskId !== undefined) ||
        typeof target !== 'string' ||
        !target.trim() ||
        target.length > 200 ||
        typeof args?.reason !== 'string' ||
        !args.reason.trim() ||
        args.reason.length > 2000
      )
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'Provide childId or taskId, and reason.',
        );
      if (!input.session.agentId)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The current session has no Miao identity.',
        );
      return result((await input.manage(action, target, args.reason)) as Record<string, unknown>);
    },
  }));
}

/** Session and authority are closed over from the verified Runtime session. Tool arguments cannot
 * select an Agent, Session, Workspace, Store, Task parent, browser or permission scope. */
export function createTemporaryTaskDelegationTool(input: {
  session: TemporaryTaskDelegationSession;
  delegate(request: { sessionId: string; requestId: string; task: string }): Promise<{
    childId: string;
    parentId: string;
    taskId: string;
    sessionId: string;
    status: HarnessTask['status'];
  }>;
}): AgentTool {
  return {
    name: 'agent_delegate_temporary_task',
    label: '分派临时任务',
    description:
      'Create a temporary leaf child for a bounded part of the current task. Check existing children first. The child has an independent session and does not receive your conversation automatically; give it the objective, inputs, scope and expected output. Available capabilities are determined by the Host. Returns childId, parentId, parentSessionId, taskId, sessionId and status. Its final reply is delivered to the parent; message an existing child for follow-up instead of creating a duplicate.',
    parameters: Type.Object({
      task: Type.String({
        minLength: 1,
        maxLength: 20_000,
        description:
          'Self-contained assignment: objective, needed inputs, scope/restrictions, expected output and evidence, and when to ask the parent. Pass only needed information; do not assume the child has your conversation history.',
      }),
    }),
    executionMode: 'sequential',
    execute: async (requestId, raw) => {
      const task = raw && typeof raw === 'object' ? (raw as { task?: unknown }).task : undefined;
      if (typeof task !== 'string' || task.trim().length === 0 || task.trim().length > 20_000)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'task must be a non-empty task description.',
          { reason: 'INVALID_ARGUMENT' },
        );
      if (!input.session.agentId)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The current session has no Miao identity.',
          { reason: 'TASK_OWNER_UNAVAILABLE' },
        );
      const delegated = await input.delegate({
        sessionId: input.session.id,
        requestId,
        task: task.trim(),
      });
      return result({
        childId: delegated.childId,
        parentId: delegated.parentId,
        parentSessionId: input.session.id,
        taskId: delegated.taskId,
        sessionId: delegated.sessionId,
        status: delegated.status,
      });
    },
  };
}

export function createTemporaryTaskReadReportTool(input: {
  session: TemporaryTaskDelegationSession;
  readReport(request: { sessionId: string; requestId: string; taskId: string }): Promise<unknown>;
}): AgentTool {
  return {
    name: 'agent_task_read_report',
    label: '读取临时任务结果',
    description:
      'Read a registered child’s saved status and result. Use childId for its current round or the exact taskId for a historical round, never sessionId. Nonterminal work or a truncated report has complete=false. A finished round does not unload the child. Check evidence before claiming business success; use the returned taskId to reconcile an automatically delivered result. Read-only.',
    parameters: Type.Object({
      childId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            'Stable child ID for its current work result. Provide childId or taskId, not both.',
        }),
      ),
      taskId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            'Exact Task ID to read that historical work round, including after later conversations. Do not substitute a session, run or Agent ID.',
        }),
      ),
    }),
    executionMode: 'sequential',
    execute: async (requestId, raw) => {
      const args = raw as { childId?: unknown; taskId?: unknown } | undefined;
      const taskId = args?.childId ?? args?.taskId;
      if (
        (args?.childId !== undefined && args?.taskId !== undefined) ||
        typeof taskId !== 'string' ||
        !taskId.trim()
      )
        throw new AgentRuntimeAdmissionError('INVALID_COMMAND', 'Provide childId or taskId.', {
          reason: 'INVALID_ARGUMENT',
        });
      if (!input.session.agentId)
        throw new AgentRuntimeAdmissionError(
          'INVALID_COMMAND',
          'The current session has no Miao identity.',
          { reason: 'TASK_OWNER_UNAVAILABLE' },
        );
      const report = await input.readReport({ sessionId: input.session.id, requestId, taskId });
      return result(
        report && typeof report === 'object' && !Array.isArray(report)
          ? (report as Record<string, unknown>)
          : { report },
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
