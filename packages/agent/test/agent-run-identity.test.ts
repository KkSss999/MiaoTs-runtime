import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  type Model,
} from '../src/model/native/index';
import { describe, expect, it, vi } from './vitest-compat';
import type { MiaoAgentEvent } from '../src/foundation/contracts';
import { MiaoAgent } from '../src/agent/miao-agent';
import { MiaoAgentEventBus } from '../src/events/runtime-events';

const model: Model<'openai-completions'> = {
  id: 'fixture',
  name: 'Fixture',
  api: 'openai-completions',
  provider: 'fixture',
  baseUrl: 'https://fixture.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32768,
  maxTokens: 4096,
};

describe('MiaoAgent run identity', () => {
  it('continues a restored session after an incomplete streamed tool call', async () => {
    const contexts: unknown[] = [];
    const response = fauxAssistantMessage('I can continue.');
    const agent = new MiaoAgent({
      sessionId: 'restored-partial',
      workspaceId: 'workspace-a',
      model: { providerId: 'fixture', modelId: 'fixture' },
      nativeModel: model,
      systemPrompt: 'Fixture',
      tools: [],
      streamFn: (_model, context) => {
        contexts.push(context);
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: response });
        stream.push({ type: 'done', reason: 'stop', message: response });
        return stream;
      },
      authProvider: { getApiKey: () => undefined },
      events: new MiaoAgentEventBus(),
    });
    const incomplete = {
      ...fauxAssistantMessage(fauxToolCall('present_result', {}, { id: 'partial' })),
      stopReason: 'error' as const,
      errorMessage: 'stream interrupted',
    };
    agent.restore([{ role: 'user', content: 'Earlier request', timestamp: 1 }, incomplete]);
    try {
      await agent.prompt('Continue');
      await agent.waitForIdle();
      expect(contexts).toHaveLength(1);
      expect(agent.getState().status).toBe('idle');
      expect(agent.getMessages()).toContainEqual(incomplete);
      expect(agent.getMessages().at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' });
    } finally {
      agent.dispose();
    }
  });
  it('settles preparation exceptions as failures before idle instead of reporting success', async () => {
    const events: MiaoAgentEvent[] = [];
    const bus = new MiaoAgentEventBus();
    bus.subscribe((event) => events.push(event));
    const agent = new MiaoAgent({
      sessionId: 'prepare-failure',
      workspaceId: 'workspace-a',
      model: { providerId: 'fixture', modelId: 'fixture' },
      nativeModel: model,
      systemPrompt: 'Fixture',
      tools: [],
      streamFn: () => {
        throw new Error('stream must not start');
      },
      getDynamicContext: () => {
        throw new Error('CONTEXT_PREPARATION_FAILED');
      },
      authProvider: { getApiKey: () => undefined },
      events: bus,
    });
    try {
      await agent.prompt('hello');
      await agent.waitForIdle();
      expect(events.some((event) => event.type === 'agent-failed')).toBe(true);
      const idle = events.find((event) => event.type === 'agent-idle');
      expect(idle?.type === 'agent-idle' && idle.state.status).toBe('error');
    } finally {
      agent.dispose();
    }
  });
  it('refuses a second prompt without renaming or failing the streaming run', async () => {
    const events: MiaoAgentEvent[] = [];
    const bus = new MiaoAgentEventBus();
    bus.subscribe((event) => events.push(event));
    const message = fauxAssistantMessage('still working', { stopReason: 'stop' });
    const streams: ReturnType<typeof createAssistantMessageEventStream>[] = [];
    const agent = new MiaoAgent({
      sessionId: 'session-a',
      workspaceId: 'workspace-a',
      model: { providerId: 'fixture', modelId: 'fixture' },
      nativeModel: model,
      systemPrompt: 'Fixture',
      tools: [],
      streamFn: () => {
        // Hold the provider stream open so the first run is still in flight.
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        streams.push(stream);
        return stream;
      },
      authProvider: { getApiKey: () => undefined },
      events: bus,
    });
    try {
      await agent.prompt('first');
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === 'agent-started')).toBe(true),
      );
      const first = events.find((event) => event.type === 'agent-started') as { runId: string };

      await expect(agent.prompt('second')).rejects.toThrow('AGENT_BUSY');
      expect(agent.isRunning()).toBe(true);
      expect(events.some((event) => event.type === 'agent-failed')).toBe(false);

      await vi.waitFor(() => expect(streams).toHaveLength(1));
      streams[0].push({ type: 'done', reason: 'stop', message });
      await agent.waitForIdle();
      const attributed = events.filter((event) => 'runId' in event && event.runId);
      expect(attributed.length).toBeGreaterThan(0);
      expect(attributed.filter((event) => event.runId !== first.runId)).toEqual([]);
      expect(events.some((event) => event.type === 'agent-idle')).toBe(true);
    } finally {
      agent.dispose();
    }
  });

  it('keeps the execution active until the failure is terminal', async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const message = {
      ...fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Network failed' }),
      provider: model.provider,
      model: model.id,
      api: model.api,
    };
    const agent = new MiaoAgent({
      sessionId: 'session-error',
      workspaceId: 'workspace-a',
      model: { providerId: model.provider, modelId: model.id },
      nativeModel: model,
      systemPrompt: 'Fixture',
      tools: [],
      streamFn: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'error', reason: 'error', error: message });
        return stream;
      },
      onAgentEvent: async (event) => {
        if (event.type === 'turn_end') {
          enter();
          await gate;
        }
      },
      authProvider: { getApiKey: () => undefined },
      events: new MiaoAgentEventBus(),
    });
    try {
      await agent.prompt('fail');
      await entered;
      expect(agent.getState().status).toBe('thinking');
      expect(agent.hasActiveExecution()).toBe(true);
      release();
      await agent.waitForIdle();
      expect(agent.getState()).toMatchObject({ status: 'error', error: { code: 'NETWORK_ERROR' } });
      expect(agent.hasActiveExecution()).toBe(false);
    } finally {
      release();
      agent.dispose();
    }
  });
});
