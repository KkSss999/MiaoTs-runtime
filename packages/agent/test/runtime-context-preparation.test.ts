import { describe, expect, it, vi } from './vitest-compat';
import { MiaoAgent } from '../src/agent/miao-agent';
import { ContextManager } from '../src/context/context-manager';
import { MiaoAgentEventBus } from '../src/events/runtime-events';
import { StaticAuthProvider } from '../src/model/auth-provider';
import { fauxProvider, fauxAssistantMessage, type Context } from '../src/model/native';

/** Integration cases authored for the final P7 regression; they do not require product assembly. */
describe('one prepared request path in the Agent adapter', () => {
  it('projects once for the model request and checks the completed turn separately', async () => {
    const faux = fauxProvider();
    const model = { ...faux.getModel(), contextWindow: 8192, maxTokens: 1024 };
    let observed: Context | undefined;
    let transformsAtDispatch = 0;
    faux.setResponses([
      (context) => {
        observed = context;
        transformsAtDispatch = transform.mock.calls.length;
        return fauxAssistantMessage('done');
      },
    ]);
    const manager = new ContextManager({
      contextWindow: () => model.contextWindow,
      maxOutputTokens: () => 1024,
    });
    const transform = vi.spyOn(manager, 'transform');
    const agent = new MiaoAgent({
      sessionId: 'session',
      workspaceId: 'workspace',
      model: { providerId: model.provider, modelId: model.id },
      nativeModel: model,
      systemPrompt: 'Framework instructions.',
      tools: [],
      streamFn: faux.provider.streamSimple,
      authProvider: new StaticAuthProvider({ faux: 'local' }),
      events: new MiaoAgentEventBus(),
      contextManager: manager,
      getContextPolicy: () => ({ id: 'integration.policy', version: 1 }),
      getContextContributions: async (input) => {
        expect(input.model).not.toHaveProperty('headers');
        expect(input.model).not.toHaveProperty('baseUrl');
        return [
          {
            id: 'facts',
            kind: 'messages',
            source: { id: 'facts', version: 1, trust: 'untrusted' },
            messages: [{ role: 'user', content: 'Current remote fact.', timestamp: 0 }],
          },
        ];
      },
    });
    try {
      await agent.prompt('hello');
      await agent.waitForIdle();
      expect(
        observed?.messages.some((message) =>
          JSON.stringify(message.content).includes('Current remote fact.'),
        ),
      ).toBe(true);
      expect(
        agent
          .getMessages()
          .some((message) => JSON.stringify(message).includes('Current remote fact.')),
      ).toBe(false);
      expect(transformsAtDispatch).toBe(1);
      expect(transform).toHaveBeenCalledTimes(2);
      expect(agent.getPreparedContext()?.snapshot.schema).toBe('miao.context.prepared/1');
    } finally {
      agent.dispose();
    }
  });

  it('aborts a legacy asynchronous context source before model dispatch, even when it ignores the signal', async () => {
    const faux = fauxProvider(),
      model = faux.getModel(),
      dispatch = vi.fn(faux.provider.streamSimple);
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const agent = new MiaoAgent({
      sessionId: 'session',
      workspaceId: 'workspace',
      model: { providerId: model.provider, modelId: model.id },
      nativeModel: model,
      systemPrompt: 'Framework.',
      tools: [],
      streamFn: dispatch,
      authProvider: new StaticAuthProvider({ faux: 'local' }),
      events: new MiaoAgentEventBus(),
      getDynamicContext: () => {
        entered();
        return new Promise<string>(() => {});
      },
    });
    try {
      const running = agent.prompt('hello');
      await reading;
      agent.abort();
      await running;
      await agent.waitForIdle();
      expect(dispatch).not.toHaveBeenCalled();
      expect(agent.getMessages().some((message) => message.role === 'assistant')).toBe(false);
    } finally {
      agent.dispose();
    }
  });
});
