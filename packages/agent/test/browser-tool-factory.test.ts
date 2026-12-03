import { describe, expect, it, vi } from './vitest-compat';
import type { MiaoAgentSession } from '../src/foundation/contracts';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { SessionTools } from '../src/runtime/session-tools';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';
import { Type } from '../src/model/native/index';

const session = { id: 'session', workspaceId: 'workspace' } as MiaoAgentSession;
const tool = {
  name: 'host_reader',
  label: 'Read',
  description: 'Host-owned reader',
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: 'text' as const, text: 'read' }], details: {} }),
};

describe('host plugin boundary', () => {
  it('rejects the retired Memory provider before startup', () => {
    expect(() => new AgentRuntime({ memoryFiles: {} } as never)).toThrow(
      'Unknown AgentRuntime option: memoryFiles',
    );
  });
  it('rejects the formerly inert JEV option rather than pretending to enable it', () => {
    expect(() => new AgentRuntime({ jev: {} } as never)).toThrow(
      'legacy JEV runtime option was not wired',
    );
  });
  it.each(['browserTools', 'hostBridge'])(
    'refuses legacy %s configuration before state changes',
    (name) => {
      const store = new InMemoryHarnessStore(),
        put = vi.spyOn(store, 'put');
      expect(() => new AgentRuntime({ harnessStore: store, [name]: {} } as never)).toThrow(
        `Unknown AgentRuntime option: ${name}`,
      );
      expect(put).not.toHaveBeenCalled();
    },
  );
  it('offers session tools and only exposes a result reader with recoverable storage', () => {
    const make = (recoverable: boolean) =>
      new SessionTools({
        roleTools: () => [tool],
        canSeeImages: () => false,
        resultStore: () => ({
          recoveryAvailable: recoverable,
          save: async () => 'id',
          read: async () => 'result',
        }),
      });
    const without = make(false),
      withStore = make(true);
    expect(without.forSession(session, () => 'run').map((item) => item.name)).toEqual([
      'host_reader',
    ]);
    expect(withStore.forSession(session, () => 'run').map((item) => item.name)).toContain(
      'context_result_read',
    );
  });
});
