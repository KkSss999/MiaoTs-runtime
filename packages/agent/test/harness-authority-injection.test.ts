import { SessionHarness } from '../src/runtime/session-harness';
import { HarnessContentCatalog } from '../src/harness/content';
import { describe, expect, it, vi } from './vitest-compat';
import { HarnessCoordinator } from '../src/harness/coordinator';
import { HarnessReportDelivery } from '../src/harness/domains/report-delivery';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';
import { AgentRuntime } from '../src/runtime/agent-runtime';

describe('host-owned Harness authority injection', () => {
  it('uses the injected Task/Execution and delivery authorities instead of creating defaults', () => {
    const store = new InMemoryHarnessStore();
    const harness = new HarnessCoordinator(store);
    const deliveries = new HarnessReportDelivery(store);
    const recoverHarness = vi.spyOn(harness, 'recover');
    const recoverDeliveries = vi.spyOn(deliveries, 'recover');

    const runtime = new AgentRuntime({ faux: true, env: {}, harness, deliveries });

    expect(runtime.harness).toBe(harness);
    expect(runtime.deliveries).toBe(deliveries);
    expect(recoverHarness).toHaveBeenCalledTimes(1);
    expect(recoverDeliveries).toHaveBeenCalledTimes(1);

    const task = harness.prepare(
      { workspaceId: 'workspace', agentId: 'agent', sessionId: 'session', storeId: null },
      { title: 'Host work', origin: 'owner' },
    );
    const linkReport = vi.spyOn(harness, 'linkReport');
    const attachExecution = vi.spyOn(harness, 'attachExecution');
    (
      runtime.sessionWorkPorts() as unknown as {
        linkReport(taskId: string, runId: string): void;
      }
    ).linkReport(task.id, 'run-1');
    runtime.executionLifecyclePorts().tasks.attachExecution(task.id, 'execution-1', 'running');
    expect(linkReport).toHaveBeenCalledWith(task.id, 'run-1');
    expect(attachExecution).toHaveBeenCalledWith(task.id, 'execution-1', 'running');
  });

  it('keeps the reference coordinator as the explicit default for standalone runtimes', () => {
    const runtime = new AgentRuntime({ faux: true, env: {} });
    expect(runtime.harness).toBeInstanceOf(HarnessCoordinator);
    expect(runtime.deliveries).toBeInstanceOf(HarnessReportDelivery);
  });

  it('rejects partial authority injection and enforces host-owned authority mode without reference fallback', () => {
    const store = new InMemoryHarnessStore();
    const harness = new HarnessCoordinator(store);
    const deliveries = new HarnessReportDelivery(store);

    expect(() => new AgentRuntime({ faux: true, env: {}, harness })).toThrow(
      /both harness and deliveries/,
    );
    expect(() => new AgentRuntime({ faux: true, env: {}, deliveries })).toThrow(
      /both harness and deliveries/,
    );
    expect(() => new AgentRuntime({ faux: true, env: {}, harnessAuthorityMode: 'host' })).toThrow(
      /explicit harness and deliveries/,
    );
    expect(
      () =>
        new AgentRuntime({
          faux: true,
          env: {},
          harnessAuthorityMode: 'host',
          harness,
          deliveries,
        }),
    ).toThrow(/explicit harnessContent or harnessAssembly\.catalog/);
  });
});

it('pins the assembly catalogue when it is the only Host content source', () => {
  const catalog = new HarnessContentCatalog({
    schemaVersion: 1,
    instructions: [{ id: 'work', description: 'Host work', text: 'Host work', source: 'host' }],
    profiles: [
      {
        id: 'host.workspace',
        role: 'workspace',
        version: 1,
        source: 'host',
        instructions: ['work'],
        contexts: [],
        skills: [],
      },
    ],
  });
  const session = new SessionHarness({
    harness: new HarnessCoordinator(new InMemoryHarnessStore()),
    skills: { list: () => [] },
    assembly: { catalog },
  } as never);
  expect(session.harnessContentSource().catalog).toEqual(catalog.export());
});
