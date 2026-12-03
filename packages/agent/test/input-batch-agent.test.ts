import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  type Context,
  type Model,
} from '../src/model/native/index';
import type { AgentMessage } from '../src/core';
import type { AgentImage, AgentQueuedInput, MiaoAgentEvent } from '../src/foundation/contracts';
import { describe, expect, it, vi } from './vitest-compat';
import { MiaoAgent } from '../src/agent/miao-agent';
import { MiaoAgentEventBus } from '../src/events/runtime-events';

type Input = Pick<AgentQueuedInput, 'id' | 'text' | 'images' | 'source' | 'sender'>;
const model: Model<'openai-completions'> = {
  id: 'fixture',
  name: 'Fixture',
  api: 'openai-completions',
  provider: 'fixture',
  baseUrl: 'https://fixture.invalid',
  reasoning: false,
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32768,
  maxTokens: 4096,
};
const image: AgentImage = { data: 'aW1hZ2U=', mimeType: 'image/png' };
const inputs: Input[] = [
  { id: 'owner-input', text: 'Owner request', images: [image], source: 'owner' },
  { id: 'host-input', text: 'Host notice', images: [], source: 'host' },
  ...(['manager', 'store', 'temporary'] as const).map((role) => ({
    id: `${role}-input`,
    text: `${role} message`,
    images: role === 'temporary' ? [image] : [],
    source: 'agent' as const,
    sender: {
      role,
      agentId: `${role}-agent`,
      sessionId: `${role}-session`,
      taskId: `${role}-task`,
      label: `${role} Miao`,
      ...(role === 'temporary' ? { childId: 'retained-child', parentId: 'parent-agent' } : {}),
    },
  })),
];

function harness(fail = false) {
  const events: MiaoAgentEvent[] = [];
  const userMessages = vi.fn();
  const bus = new MiaoAgentEventBus();
  bus.subscribe((event) => events.push(event));
  const streams: ReturnType<typeof createAssistantMessageEventStream>[] = [];
  const message = fauxAssistantMessage('Batch processed.', { stopReason: 'stop' });
  const stream = vi.fn((_model: unknown, _context: Context) => {
    if (fail) throw new Error('Fixture provider unavailable');
    const output = createAssistantMessageEventStream();
    output.push({ type: 'start', partial: message });
    streams.push(output);
    return output;
  });
  const agent = new MiaoAgent({
    sessionId: 'recipient-session',
    workspaceId: 'workspace',
    model: { providerId: 'fixture', modelId: 'fixture' },
    nativeModel: model,
    systemPrompt: 'Fixture',
    tools: [],
    streamFn: stream,
    authProvider: { getApiKey: () => undefined },
    events: bus,
    onUserMessage: userMessages,
  });
  const finish = async () => {
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    streams[0]!.push({ type: 'done', reason: 'stop', message });
    await agent.waitForIdle();
  };
  return { agent, events, userMessages, stream, finish };
}

function queuedMessages(agent: MiaoAgent): Array<AgentMessage & Record<string, unknown>> {
  return agent.getMessages().filter((message) => message.role === 'user') as Array<
    AgentMessage & Record<string, unknown>
  >;
}

describe('MiaoAgent batched input', () => {
  it('delivers five independent sender messages and attachments in order through one provider call and run', async () => {
    const h = harness();
    try {
      await h.agent.promptBatch(inputs, 'queue');
      await vi.waitFor(() => expect(h.stream).toHaveBeenCalledOnce());
      const messages = queuedMessages(h.agent);
      expect(messages).toHaveLength(5);
      inputs.forEach((input, index) => {
        expect(messages[index]).toMatchObject({
          role: 'user',
          miaoInputId: input.id,
          miaoInputDelivery: 'queue',
          miaoInputSource: input.source,
          content: input.images.length
            ? [
                { type: 'text', text: input.text },
                ...input.images.map((item) => ({ type: 'image', ...item })),
              ]
            : input.text,
        });
        if (input.sender) expect(messages[index]).toHaveProperty('miaoInputSender', input.sender);
        else expect(messages[index]).not.toHaveProperty('miaoInputSender');
      });
      const providerUsers = h.stream.mock.calls[0]![1].messages.filter(
        (message) => message.role === 'user',
      );
      expect(providerUsers.map((message) => message.content)).toEqual(
        messages.map((message) => message.content),
      );
      const runId = h.agent.getState().runId;
      expect(h.userMessages.mock.calls.map((call) => [call[0], call[1], call[2], call[3]])).toEqual(
        inputs.map((input) => [input.text, input.images, runId, input.id]),
      );
      await h.finish();
      expect(h.stream).toHaveBeenCalledOnce();
      expect(h.events.filter((event) => event.type === 'agent-started')).toHaveLength(1);
      expect(
        h.events
          .filter((event) => 'runId' in event && event.runId)
          .every((event) => event.runId === runId),
      ).toBe(true);
    } finally {
      h.agent.dispose();
    }
  });

  it.each(['prompt', 'queue', 'steer', 'interrupt'] as const)(
    'retains the %s delivery on a single-message batch',
    async (delivery) => {
      const h = harness();
      try {
        await h.agent.promptBatch([inputs[2]!], delivery);
        await vi.waitFor(() => expect(h.stream).toHaveBeenCalledOnce());
        expect(queuedMessages(h.agent)).toMatchObject([
          {
            miaoInputId: inputs[2]!.id,
            miaoInputDelivery: delivery,
            miaoInputSource: 'agent',
            miaoInputSender: inputs[2]!.sender,
          },
        ]);
        await h.finish();
      } finally {
        h.agent.dispose();
      }
    },
  );

  it('rejects overlapping batch and legacy prompts without altering the live run or transcript', async () => {
    const h = harness();
    try {
      await h.agent.promptBatch([inputs[0]!], 'prompt');
      await vi.waitFor(() => expect(h.stream).toHaveBeenCalledOnce());
      const runId = h.agent.getState().runId;
      const state = h.agent.getState();
      await expect(h.agent.promptBatch([inputs[1]!], 'queue')).rejects.toThrow('AGENT_BUSY');
      await expect(h.agent.prompt('overlap')).rejects.toThrow('AGENT_BUSY');
      expect(h.agent.getState()).toMatchObject({ runId, status: state.status, error: undefined });
      expect(queuedMessages(h.agent).map((message) => message.miaoInputId)).toEqual([
        inputs[0]!.id,
      ]);
      expect(h.events.some((event) => event.type === 'agent-failed')).toBe(false);
      await h.finish();
      expect(h.stream).toHaveBeenCalledOnce();
    } finally {
      h.agent.dispose();
    }
  });

  it.each([0, 6])('rejects %i inputs before creating or changing a run', async (length) => {
    const h = harness();
    const invalid = Array.from({ length }, () => inputs[0]!);
    try {
      await expect(h.agent.promptBatch(invalid, 'queue')).rejects.toThrow('between 1 and 5');
      expect(h.agent.getState()).toMatchObject({ status: 'idle', runId: undefined });
      expect(h.agent.getMessages()).toEqual([]);
      expect(h.events).toEqual([]);
      expect(h.stream).not.toHaveBeenCalled();
      await h.agent.promptBatch([inputs[0]!], 'prompt');
      await vi.waitFor(() => expect(h.stream).toHaveBeenCalledOnce());
      const runId = h.agent.getState().runId;
      await expect(h.agent.promptBatch(invalid, 'queue')).rejects.toThrow('between 1 and 5');
      expect(h.agent.getState()).toMatchObject({ runId });
      expect(queuedMessages(h.agent)).toHaveLength(1);
      await h.finish();
    } finally {
      h.agent.dispose();
    }
  });

  it('retains provider failure and run identity when an invalid batch follows it', async () => {
    const h = harness(true);
    try {
      await h.agent.promptBatch([inputs[0]!], 'prompt');
      await h.agent.waitForIdle();
      const failed = h.agent.getState();
      expect(failed.status).toBe('error');
      expect(failed.runId).toEqual(expect.any(String));
      await expect(h.agent.promptBatch([], 'queue')).rejects.toThrow('between 1 and 5');
      expect(h.agent.getState()).toMatchObject({
        status: 'error',
        runId: failed.runId,
        error: failed.error,
      });
      expect(h.stream).toHaveBeenCalledOnce();
    } finally {
      h.agent.dispose();
    }
  });

  it('keeps the legacy single-message prompt metadata and image API compatible', async () => {
    const h = harness();
    try {
      await h.agent.prompt('Legacy input', [image], {
        inputId: 'legacy-id',
        delivery: 'interrupt',
        source: 'agent',
        sender: inputs[4]!.sender,
      });
      await vi.waitFor(() => expect(h.stream).toHaveBeenCalledOnce());
      expect(queuedMessages(h.agent)).toMatchObject([
        {
          miaoInputId: 'legacy-id',
          miaoInputDelivery: 'interrupt',
          miaoInputSource: 'agent',
          miaoInputSender: inputs[4]!.sender,
          content: [
            { type: 'text', text: 'Legacy input' },
            { type: 'image', ...image },
          ],
        },
      ]);
      await h.finish();
    } finally {
      h.agent.dispose();
    }
  });
});
