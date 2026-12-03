import { Type, type Model } from '../src/model/native/index';
import type { AgentTool } from '../src/core';
import type { MiaoAgentEvent } from '../src/foundation/contracts';
import { describe, expect, it, vi } from './vitest-compat';
import { MiaoAgent, type MiaoAgentOptions, type ToolCallAudit } from '../src/agent/miao-agent';
import { MiaoAgentEventBus } from '../src/events/runtime-events';
import { ToolExecutionPolicy } from '../src/foundation/tools/execution-policy';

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

function harness(
  options: {
    tool?: AgentTool;
    execute?: AgentTool['execute'];
    before?: MiaoAgentOptions['onBeforeToolCall'];
    policy?: ToolExecutionPolicy;
    sessionId?: string;
  } = {},
) {
  const events: MiaoAgentEvent[] = [];
  const audits: ToolCallAudit[] = [];
  const bus = new MiaoAgentEventBus();
  bus.subscribe((event) => events.push(event));
  const execute = vi.fn(
    options.execute ??
      options.tool?.execute ??
      (async (_id, args) => ({
        content: [{ type: 'text' as const, text: args.target }],
        details: {
          observed: args.target,
          snapshotId: 'snapshot',
          documentId: 'document',
          url: 'https://seller.test/',
          nodes: 1,
          refs: 1,
          complete: true,
        },
      })),
  );
  const stream = vi.fn(() => {
    throw new Error('A developer tool must not invoke the model');
  });
  const policy = options.policy ?? new ToolExecutionPolicy();
  const sessionId = options.sessionId ?? 'session-a';
  const tool = policy.bind(
    options.tool
      ? { ...options.tool, execute }
      : {
          name: 'browser_observe',
          label: 'Observe',
          description: 'Fixture observation',
          parameters: Type.Object(
            { target: Type.String({ minLength: 1 }) },
            { additionalProperties: false },
          ),
          execute,
        },
    { workspaceId: 'workspace-a', agentId: 'agent-a', sessionId },
  );
  const agent = new MiaoAgent({
    sessionId,
    workspaceId: 'workspace-a',
    model: { providerId: 'fixture', modelId: 'fixture' },
    nativeModel: model,
    systemPrompt: 'Fixture',
    tools: [tool],
    streamFn: stream,
    authProvider: { getApiKey: () => undefined },
    events: bus,
    onBeforeToolCall: (audit) => {
      audits.push(audit);
      return options.before?.(audit);
    },
    onAfterToolCall: (audit) => audits.push(audit),
  });
  return { agent, events, audits, execute, stream, tool };
}

describe('direct developer tool execution', () => {
  it('reports a directly delivered download via the existing browser wait without a model turn', async () => {
    const bridge = {
      request: vi.fn(async () => ({
        condition: 'download',
        waitedMs: 10,
        timedOut: false,
        url: 'https://sample.test/',
        title: 'Sample',
        download: {
          id: 'dl',
          state: 'completed',
          savePath: '/work/report.csv',
          bytes: 8,
          sha256: 'a'.repeat(64),
        },
      })),
    };
    const tool: AgentTool = {
      name: 'browser_wait',
      label: 'Wait',
      description: 'Host plugin download wait',
      parameters: Type.Object({ condition: Type.String() }),
      execute: async (_id, args) => {
        const value = await bridge.request(args as never);
        return { content: [], details: { ...value, atomicReceipt: { status: 'returned' } } };
      },
    };
    const h = harness({ tool });
    try {
      const result = await h.agent.executeDeveloperTool('browser_wait', { condition: 'download' });
      expect(result.details).toMatchObject({
        download: { state: 'completed' },
        atomicReceipt: { status: 'returned' },
      });
      expect(h.events.some((e) => e.type === 'tool-failed')).toBe(false);
      expect(h.stream).not.toHaveBeenCalled();
    } finally {
      h.agent.dispose();
    }
  });
  it('uses the current installed policy-bound executor, audit, identity and lifecycle without a model turn or transcript mutation', async () => {
    const policy = new ToolExecutionPolicy();
    const lock = vi.spyOn(policy, 'run');
    const h = harness({ policy });
    try {
      const prepared = vi.fn(() => {
        expect(h.agent.getState().runId).toBeUndefined();
        expect(h.events).toEqual([]);
        expect(h.audits).toEqual([]);
      });
      expect(
        await h.agent.executeDeveloperTool('browser_observe', { target: '商品标题' }, prepared),
      ).toMatchObject({ details: { observed: '商品标题' } });
      expect(prepared).toHaveBeenCalledOnce();
      expect(h.agent.getState()).toMatchObject({ status: 'idle', activeTool: undefined });
      expect(h.agent.getMessages()).toEqual([]);
      expect(h.stream).not.toHaveBeenCalled();
      expect(lock).toHaveBeenCalledTimes(1);
      const started = h.events.find((event) => event.type === 'tool-started')!;
      expect(started).toMatchObject({
        sessionId: 'session-a',
        runId: expect.any(String),
        toolName: 'browser_observe',
        args: { target: '商品标题' },
      });
      expect(h.audits).toEqual([
        expect.objectContaining({
          phase: 'before',
          runId: started.runId,
          toolCallId: expect.any(String),
        }),
        expect.objectContaining({
          phase: 'after',
          runId: started.runId,
          toolCallId: expect.any(String),
          isError: false,
        }),
      ]);
      expect(
        h.events
          .filter((event) =>
            ['agent-started', 'tool-started', 'tool-completed', 'agent-idle'].includes(event.type),
          )
          .map((event) => event.type),
      ).toEqual(['agent-started', 'tool-started', 'tool-completed', 'agent-idle']);

      const replacement = vi.fn(async () => ({
        content: [{ type: 'text' as const, text: 'refreshed' }],
        details: 'refreshed',
      }));
      h.agent.refreshToolExecutors([{ ...h.tool, execute: replacement }]);
      expect(
        await h.agent.executeDeveloperTool('browser_observe', { target: '草稿' }),
      ).toHaveProperty('details', 'refreshed');
      expect(replacement).toHaveBeenCalledOnce();
    } finally {
      h.agent.dispose();
    }
  });

  it('rejects unavailable tools and invalid current-schema arguments before starting a run', () => {
    const h = harness();
    try {
      const prepared = vi.fn();
      expect(() => h.agent.executeDeveloperTool('arbitrary_script', {}, prepared)).toThrow(
        'DEV_TOOL_UNAVAILABLE',
      );
      for (const args of [{}, { target: '' }, { target: '草稿', script: 'void 0' }])
        expect(() => h.agent.executeDeveloperTool('browser_observe', args, prepared)).toThrow();
      expect(prepared).not.toHaveBeenCalled();
      expect(h.execute).not.toHaveBeenCalled();
      expect(h.audits).toEqual([]);
      expect(h.events).toEqual([]);
      expect(h.agent.getState().status).toBe('idle');
      expect(h.agent.getState().runId).toBeUndefined();
    } finally {
      h.agent.dispose();
    }
  });

  it('honors before-call policy without dispatching or claiming a completed tool', async () => {
    const h = harness({ before: () => ({ block: true, reason: 'STORE_SCOPE_DENIED' }) });
    try {
      await expect(
        h.agent.executeDeveloperTool('browser_observe', { target: '草稿' }),
      ).rejects.toThrow('STORE_SCOPE_DENIED');
      expect(h.execute).not.toHaveBeenCalled();
      expect(h.audits.map((audit) => audit.phase)).toEqual(['before']);
      expect(
        h.events.some((event) => event.type === 'tool-started' || event.type === 'tool-completed'),
      ).toBe(false);
      expect(h.events.at(-1)?.type).toBe('agent-idle');
      expect(h.agent.getState().status).toBe('error');
    } finally {
      h.agent.dispose();
    }
  });

  it('reports a tool failure once and keeps the terminal failure visible to idle waiters', async () => {
    const h = harness({
      execute: async () => {
        throw new Error('TARGET_NOT_FOUND');
      },
    });
    try {
      await expect(
        h.agent.executeDeveloperTool('browser_observe', { target: '草稿' }),
      ).rejects.toThrow('TARGET_NOT_FOUND');
      await h.agent.waitForIdle();
      expect(h.audits).toHaveLength(2);
      expect(h.audits[1]).toMatchObject({ phase: 'after', isError: true });
      expect(h.events.filter((event) => event.type === 'tool-failed')).toHaveLength(1);
      expect(h.events.some((event) => event.type === 'tool-completed')).toBe(false);
      expect(h.agent.getState().status).toBe('error');
    } finally {
      h.agent.dispose();
    }
  });

  it('rejects overlap, propagates cancellation and retains ownership until an uncooperative tool settles', async () => {
    let finish!: () => void;
    let toolSignal: AbortSignal | undefined;
    const h = harness({
      execute: async (_id, _args, signal) => {
        toolSignal = signal;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { content: [], details: 'late result' };
      },
    });
    try {
      const pending = h.agent.executeDeveloperTool('browser_observe', { target: '草稿' });
      const settled = pending.catch((error) => error);
      await vi.waitFor(() => expect(finish).toBeDefined());
      expect(h.agent.inputStatus()).toMatchObject({ running: true, writeInFlight: true });
      expect(() => h.agent.executeDeveloperTool('browser_observe', { target: '重试' })).toThrow(
        'DEV_TOOL_AGENT_BUSY',
      );
      h.agent.abort();
      expect(toolSignal?.aborted).toBe(true);
      expect(h.agent.isRunning()).toBe(true);
      finish();
      expect(await settled).toMatchObject({ code: 'ABORTED' });
      await h.agent.waitForIdle();
      expect(h.agent.getState().status).toBe('idle');
      expect(h.audits[1]).toMatchObject({ phase: 'after', isError: true });
      expect(h.events.some((event) => event.type === 'agent-aborted')).toBe(true);
      expect(h.events.some((event) => event.type === 'tool-completed')).toBe(false);
      expect(h.execute).toHaveBeenCalledOnce();
    } finally {
      finish?.();
      h.agent.dispose();
    }
  });
});
