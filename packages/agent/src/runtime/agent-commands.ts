import { z } from 'zod';
import { MiaoSettingsSchema } from '../foundation/contracts/settings';
const id = z.string().min(1).max(256);
const session = z.object({ sessionId: id });
const model = z
  .object({
    providerId: id,
    modelId: id,
    thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    maxOutputTokens: z.number().int().positive().optional(),
  })
  .passthrough();
const image = z.object({ data: z.string(), mimeType: z.string().min(1) });
const send = session.extend({
  requestId: id,
  mode: z.enum(['queue', 'steer', 'interrupt']),
  text: z.string().max(100000),
  images: z.array(image).optional(),
  confirmWrite: z.boolean().optional(),
});
const text = session.extend({ text: z.string().max(100000), images: z.array(image).optional() });
/** Internal framework compatibility commands. Product/OS operations are not registered here. */
export const AGENT_COMMAND_PAYLOAD_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  'apply-settings': z.object({ settings: MiaoSettingsSchema }).strict(),
  'create-session': z.object({
    workspaceId: id,
    agentId: id.optional(),
    title: z.string().max(200).optional(),
    model: model.optional(),
  }),
  'prepare-session': session,
  'restore-session': session,
  'destroy-session': session,
  'rename-session': session.extend({ title: z.string().max(200) }),
  'list-sessions': z.object({ workspaceId: id.optional() }),
  'get-state': session,
  prompt: text,
  abort: session,
  steer: text,
  'follow-up': text,
  'interrupt-and-prompt': text,
  'input-send': send,
  'input-state': session,
  'input-pause': session,
  'input-resume': session,
  'input-update': session.extend({
    inputId: id,
    text: z.string().optional(),
    images: z.array(image).optional(),
  }),
  'input-remove': session.extend({ inputId: id }),
  'input-move': session.extend({ inputId: id, toIndex: z.number().int().nonnegative() }),
  'input-promote': session.extend({ inputId: id }),
  'read-conversation': session.extend({
    workspaceId: id,
    before: z.number().optional(),
    revision: z.string().optional(),
  }),
  'task-delegate': session.extend({
    requestId: id,
    task: z.string().min(1).max(20000),
    source: z.enum(['user', 'host']).optional(),
  }),
  'list-harness-tasks': z.object({ workspaceId: id, sessionId: id.optional() }),
  'get-harness-task': z.object({ workspaceId: id, taskId: id }),
  'resume-harness-task': z.object({ workspaceId: id, taskId: id }),
  'answer-ask': session.extend({ askId: id, answer: z.string().min(1).max(4000) }),
  'list-pending-asks': z.object({}),
  'set-model': session.extend({ model }),
  'set-thinking-level': session.extend({
    level: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
  }),
  'compact-session': session.extend({ instructions: z.string().max(4000).optional() }),
  'list-skills': session,
  'list-models': z.object({ providerId: id.optional() }),
  'list-providers': z.object({}),
  'list-agent-runs': z.object({ workspaceId: id, agentId: id.optional() }),
  'get-agent-run': z.object({ runId: id }),
  'cancel-agent-run': z.object({ runId: id }),
  'apply-model-catalog': z.object({ models: z.array(z.record(z.string(), z.unknown())) }),
  'apply-provider-catalog': z.object({
    providers: z.array(z.record(z.string(), z.unknown())),
    models: z.array(z.record(z.string(), z.unknown())),
  }),
  'test-set-faux-responses': z.object({
    responses: z.array(
      z.object({
        text: z.string().optional(),
        thinking: z.string().optional(),
        toolCall: z
          .object({ name: id, arguments: z.record(z.string(), z.unknown()).optional() })
          .optional(),
        stopReason: z.enum(['toolUse', 'length']).optional(),
      }),
    ),
  }),
  health: z.object({}),
  shutdown: z.object({}),
};
export type AgentCommandType = string;
