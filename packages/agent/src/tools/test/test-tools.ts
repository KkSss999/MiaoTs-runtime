import { Type } from '../../model/native/index';
import type { AgentTool } from '../../core';

/**
 * Gate 3 verification tools.
 *
 * These exist to prove native tool calling / abort / progress behaviour and
 * are registered ONLY in development / test runtimes.
 */

export const echoTool: AgentTool = {
  name: 'miao_test_echo',
  label: 'Echo',
  description: 'Echo the provided message back to the caller.',
  parameters: Type.Object({
    message: Type.String(),
  }),
  execute: async (_toolCallId, params) => {
    const { message } = params as { message: string };
    return {
      content: [{ type: 'text', text: message }],
      details: { echoed: message },
    };
  },
};

export const addTool: AgentTool = {
  name: 'miao_test_add',
  label: 'Add Numbers',
  description: 'Add two numbers together.',
  parameters: Type.Object({
    a: Type.Number(),
    b: Type.Number(),
  }),
  execute: async (_toolCallId, params) => {
    const { a, b } = params as { a: number; b: number };
    return {
      content: [{ type: 'text', text: String(a + b) }],
      details: { sum: a + b },
    };
  },
};

export const delayTool: AgentTool = {
  name: 'miao_test_delay',
  label: 'Delay',
  description: 'Wait for the given number of milliseconds. Used to test abort and progress.',
  parameters: Type.Object({
    milliseconds: Type.Number(),
  }),
  executionMode: 'sequential',
  execute: async (_toolCallId, params, signal, onUpdate) => {
    const { milliseconds } = params as { milliseconds: number };
    const total = Math.max(0, milliseconds);
    const startedAt = Date.now();

    await new Promise<void>((resolve, reject) => {
      const tick = setInterval(() => {
        onUpdate?.({
          content: [{ type: 'text', text: `waited ${Date.now() - startedAt}ms` }],
          details: { waitedMs: Date.now() - startedAt, aborted: false },
        });
      }, 250);

      const timer = setTimeout(() => {
        clearInterval(tick);
        resolve();
      }, total);

      const onAbort = (): void => {
        clearTimeout(timer);
        clearInterval(tick);
        reject(new Error('miao_test_delay aborted'));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    return {
      content: [{ type: 'text', text: `waited ${total}ms` }],
      details: { waitedMs: total, aborted: false },
    };
  },
};

export function createTestTools(): AgentTool[] {
  return [echoTool, addTool, delayTool];
}
