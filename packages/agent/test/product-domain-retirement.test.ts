import { describe, expect, it, vi } from './vitest-compat';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';
import { parseResourceAddress } from '../src/foundation/contracts/resource-address';
import { ExecutorIdentitySchema } from '../src/foundation/contracts/execution/identity';

describe('retired product-domain runtime boundaries', () => {
  it('rejects a knowledge resource address as an unknown scheme', () => {
    const parsed = parseResourceAddress('knowledge://notes/a.md');
    expect(parsed).toMatchObject({ code: 'RESOURCE_INVALID' });
  });

  it('rejects routine executor identity', () => {
    expect(() =>
      ExecutorIdentitySchema.parse({
        kind: 'routine',
        implementationId: 'routine-1',
        implementationVersion: 1,
      }),
    ).toThrow();
  });

  it('refuses retired Memory and Browser runtime options before state changes', () => {
    expect(() => new AgentRuntime({ memoryFiles: {} } as never)).toThrow(
      'Unknown AgentRuntime option: memoryFiles',
    );
    expect(() => new AgentRuntime({ browserTools: {} } as never)).toThrow(
      'Unknown AgentRuntime option: browserTools',
    );
    const store = new InMemoryHarnessStore();
    const put = vi.spyOn(store, 'put');
    expect(() => new AgentRuntime({ harnessStore: store, hostBridge: {} } as never)).toThrow(
      'Unknown AgentRuntime option: hostBridge',
    );
    expect(put).not.toHaveBeenCalled();
  });

  it('keeps the runtime constructible without product Memory injection', () => {
    expect(() => new AgentRuntime({ faux: true })).not.toThrow();
  });
});
