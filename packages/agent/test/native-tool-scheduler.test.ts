import { describe, expect, it, vi } from './vitest-compat';
import {
  Type,
  fauxAssistantMessage,
  fauxToolCall,
  createAssistantMessageEventStream,
  type Api,
  type Model,
} from '../src/model/native/index';
import type { AgentTool } from '../src/core';
import { createAgent } from '../src/agent/agent-factory';
import { ToolExecutionPolicy } from '../src/foundation/tools/execution-policy';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture(tools: AgentTool[], names: string[], limit = 2) {
  const model: Model<Api> = {
    id: 'scheduler',
    name: 'Scheduler',
    api: 'openai-completions',
    provider: 'openai',
    baseUrl: '',
    reasoning: false,
    input: ['text'],
    contextWindow: 8192,
    maxTokens: 512,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let requests = 0;
  const finalized: string[] = [];
  const agent = createAgent({
    sessionId: 'scheduler',
    model,
    systemPrompt: 'Use the supplied tools.',
    tools,
    maxParallelToolCalls: limit,
    authProvider: { getApiKey: () => undefined },
    afterToolCall: async (context) => {
      finalized.push(context.toolCall.id);
      return undefined;
    },
    streamFn: () => {
      const message =
        requests++ === 0
          ? fauxAssistantMessage(
              names.map((name, i) => fauxToolCall(name, { id: i }, { id: `call_${i}` })),
              { stopReason: 'toolUse' },
            )
          : fauxAssistantMessage('done', { stopReason: 'stop' });
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message });
      stream.push({
        type: 'done',
        reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
        message,
      });
      return stream;
    },
  });
  return {
    agent,
    finalized,
    dispose: async () => {
      agent.dispose();
      await agent.waitForIdle();
    },
  };
}

describe('native tool batch scheduler', () => {
  it('continues a large batch until every requested tool has run', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'done' }],
      details: {},
    }));
    const tool: AgentTool = {
      name: 'read',
      label: 'read',
      description: 'read',
      parameters: Type.Object({ id: Type.Integer() }),
      executionMode: 'parallel',
      execute,
    };
    const f = await fixture([tool], Array(150).fill('read'));
    try {
      await f.agent.prompt('read');
      expect(execute).toHaveBeenCalledTimes(150);
      expect(f.finalized).toHaveLength(150);
    } finally {
      await f.dispose();
    }
  });
  it('uses a bounded rolling pool while finalizing results in model order', async () => {
    const gates = Array.from({ length: 5 }, deferred);
    const starts: number[] = [];
    let active = 0,
      peak = 0;
    const tool: AgentTool = {
      name: 'read',
      label: 'read',
      description: 'read',
      parameters: Type.Object({ id: Type.Integer() }),
      executionMode: 'parallel',
      execute: async (_id, args) => {
        const id = (args as { id: number }).id;
        starts.push(id);
        active++;
        peak = Math.max(peak, active);
        await gates[id]!.promise;
        active--;
        return { content: [{ type: 'text', text: String(id) }], details: {} };
      },
    };
    const f = await fixture([tool], Array(5).fill('read'));
    try {
      const run = f.agent.prompt('read');
      await vi.waitFor(() => expect(starts).toEqual([0, 1]));
      gates[1]!.resolve();
      await vi.waitFor(() => expect(starts).toEqual([0, 1, 2]));
      expect(f.finalized).toEqual([]);
      gates[0]!.resolve();
      gates[2]!.resolve();
      await vi.waitFor(() => expect(starts.length).toBe(5));
      gates[4]!.resolve();
      gates[3]!.resolve();
      await run;
      expect(peak).toBe(2);
      expect(f.finalized).toEqual(['call_0', 'call_1', 'call_2', 'call_3', 'call_4']);
      expect(
        f.agent.state.messages
          .filter((message) => message.role === 'toolResult')
          .map((message) => message.toolCallId),
      ).toEqual(f.finalized);
    } finally {
      gates.forEach((gate) => gate.resolve());
      await f.dispose();
    }
  });
  it('keeps a sequential call as a local barrier without serializing independent reads on either side', async () => {
    const gates = Array.from({ length: 5 }, deferred);
    const starts: number[] = [];
    const tool = (name: string, executionMode: 'parallel' | 'sequential'): AgentTool => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({ id: Type.Integer() }),
      executionMode,
      execute: async (_id, args) => {
        const id = (args as { id: number }).id;
        starts.push(id);
        await gates[id]!.promise;
        return { content: [{ type: 'text', text: 'done' }], details: {} };
      },
    });
    const f = await fixture(
      [tool('read', 'parallel'), tool('write', 'sequential')],
      ['read', 'read', 'write', 'read', 'read'],
    );
    try {
      const run = f.agent.prompt('work');
      await vi.waitFor(() => expect(starts).toEqual([0, 1]));
      gates[0]!.resolve();
      await Promise.resolve();
      expect(starts).toEqual([0, 1]);
      gates[1]!.resolve();
      await vi.waitFor(() => expect(starts).toEqual([0, 1, 2]));
      gates[2]!.resolve();
      await vi.waitFor(() => expect(starts).toEqual([0, 1, 2, 3, 4]));
      gates[3]!.resolve();
      gates[4]!.resolve();
      await run;
    } finally {
      gates.forEach((gate) => gate.resolve());
      await f.dispose();
    }
  });
  it('drains started calls and pairs every skipped call after abort without dispatching more tools', async () => {
    const gates = Array.from({ length: 5 }, deferred);
    const starts: number[] = [];
    const tool: AgentTool = {
      name: 'read',
      label: 'read',
      description: 'read',
      parameters: Type.Object({ id: Type.Integer() }),
      executionMode: 'parallel',
      execute: async (_id, args) => {
        const id = (args as { id: number }).id;
        starts.push(id);
        await gates[id]!.promise;
        return { content: [{ type: 'text', text: 'read complete' }], details: {} };
      },
    };
    const f = await fixture([tool], Array(5).fill('read'));
    try {
      const run = f.agent.prompt('read');
      await vi.waitFor(() => expect(starts).toHaveLength(2));
      f.agent.abort();
      gates[0]!.resolve();
      gates[1]!.resolve();
      await run;
      expect(starts).toEqual([0, 1]);
      const results = f.agent.state.messages.filter((message) => message.role === 'toolResult');
      expect(results).toHaveLength(5);
      expect(results.filter((message) => message.isError)).toHaveLength(3);
    } finally {
      gates.forEach((gate) => gate.resolve());
      await f.dispose();
    }
  });
});

it('serializes a shared resource across sessions and keeps distinct resources independent', async () => {
  const policy = new ToolExecutionPolicy();
  const gate = deferred();
  const starts: string[] = [];
  const one = policy.run('tab-one', undefined, async () => {
    starts.push('one');
    await gate.promise;
  });
  const two = policy.run('tab-one', undefined, async () => {
    starts.push('two');
  });
  const separate = policy.run('tab-two', undefined, async () => {
    starts.push('separate');
  });
  await separate;
  expect(starts).toEqual(['one', 'separate']);
  gate.resolve();
  await Promise.all([one, two]);
  expect(starts).toEqual(['one', 'separate', 'two']);
});

it('keeps independently scoped pure reads parallel at the actual tool-policy boundary', async () => {
  const policy = new ToolExecutionPolicy();
  const gate = deferred();
  const starts: number[] = [];
  const tool: AgentTool = {
    name: 'context_result_read',
    executionMode: 'parallel',
    label: 'read',
    description: 'read',
    parameters: Type.Object({ id: Type.Integer() }),
    execute: async (_id, args) => {
      starts.push((args as { id: number }).id);
      await gate.promise;
      return { content: [], details: {} };
    },
  };
  const bound = policy.bind(tool, { sessionId: 'one', workspaceId: 'workspace', agentId: 'agent' });
  const first = bound.execute('one', { id: 1 });
  const second = bound.execute('two', { id: 2 });
  await vi.waitFor(() => expect(starts).toEqual([1, 2]));
  gate.resolve();
  await Promise.all([first, second]);
});

it('does not dispatch a cancelled operation queued behind a shared resource', async () => {
  const policy = new ToolExecutionPolicy();
  const gate = deferred();
  const controller = new AbortController();
  const first = policy.run('shared', undefined, () => gate.promise);
  const work = vi.fn(async () => undefined);
  const pending = policy.run('shared', controller.signal, work);
  // A detached `expect(promise).rejects` never settles in bun 1.4.4 when the rejection arrives
  // later, so keep the failure as a value and assert once it is available.
  const failure = pending.then(
    () => undefined,
    (error: unknown) => error,
  );
  controller.abort();
  gate.resolve();
  await first;
  expect(await failure).toBeInstanceOf(Error);
  expect(work).not.toHaveBeenCalled();
  await expect(policy.run('shared', undefined, async () => 'released')).resolves.toBe('released');
});

it('holds the resource until an already-started cooperative cancellation actually settles', async () => {
  const policy = new ToolExecutionPolicy();
  const gate = deferred();
  const controller = new AbortController();
  const first = policy.run('shared', controller.signal, () => gate.promise);
  await Promise.resolve();
  controller.abort();
  const work = vi.fn(async () => undefined);
  const next = policy.run('shared', undefined, work);
  await Promise.resolve();
  expect(work).not.toHaveBeenCalled();
  gate.resolve();
  await Promise.all([first, next]);
  expect(work).toHaveBeenCalledTimes(1);
});
