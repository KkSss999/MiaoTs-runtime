import { describe, expect, it } from './vitest-compat';
import { SessionHarness } from '../src/runtime/session-harness';
import { InMemoryHarnessStore } from '../src/harness/in-memory-store';
import type { HarnessRecord } from '../src/foundation/contracts/index';
import {
  CanonicalModelCompletionSchema,
  MODEL_CODEC_VERSION,
} from '../src/foundation/model/canonical';

/**
 * A parent reads a child's tool list. The live plan only exists while this process holds the
 * Session, so after a restart the answer has to come from the assembled record — and when neither
 * exists it must be "unknown", not an empty list that reads as "this child has no tools".
 */
function assembled(
  sessionId: string,
  taskId: string,
  toolNames: string[],
  at: number,
): HarnessRecord {
  return {
    kind: 'journal',
    id: `assembled-${at}`,
    revision: 0,
    createdAt: at,
    updatedAt: at,
    workspaceId: 'w1',
    sessionId,
    agentId: 'child-agent',
    storeId: null,
    taskId,
    executionId: null,
    type: 'harness.assembled',
    data: { revision: `rev-${at}`, toolNames },
  } as HarnessRecord;
}

function harnessWith(store: InMemoryHarnessStore) {
  return new SessionHarness({
    harness: {
      store,
      currentTask: () => null,
      checkpoint: () => undefined,
      journal: () => {},
      context: () => null,
    },
    skills: { list: () => [] },
    hasSkillSources: () => false,
    scopeRoot: () => undefined,
    identity: () => ({ provider: 'test', name: 'child' }) as never,
    canSeeImages: () => false,
    limitations: () => [],
    isResearch: () => false,
    researchToolAllowed: () => true,
    childSummary: () => '',
    childRelation: () => null,
    discoverSkills: () => [],
    adoptSkill: () => undefined,
    preparationFailed: () => {},
    allowUnofficialTools: true,
    disposed: () => false,
    now: () => 100,
  } as never);
}

describe('the tool list a child reports', () => {
  it('accepts a response with more than 512 tool calls', () => {
    const toolCalls = Array.from({ length: 513 }, (_, i) => ({
      id: `call-${i}`,
      name: 'read',
      arguments: {},
    }));
    expect(
      CanonicalModelCompletionSchema.parse({
        schemaVersion: MODEL_CODEC_VERSION,
        text: '',
        reasoning: '',
        toolCalls,
        stopReason: 'tool-calls',
        usage: { inputTokens: 0, outputTokens: 0 },
      }).toolCalls,
    ).toHaveLength(513);
  });
  it('reads the assembled record after a restart, bound to that round', () => {
    const store = new InMemoryHarnessStore();
    store.put(assembled('child', 'task-1', ['wr_run', 'file_read'], 10));
    const harness = harnessWith(store);
    expect(harness.assembledTools('child')).toEqual({
      tools: ['wr_run', 'file_read'],
      source: 'persisted',
      taskId: 'task-1',
      assembledAt: 10,
    });
  });

  it('reports unknown, never an empty list, when nothing was recorded', () => {
    const harness = harnessWith(new InMemoryHarnessStore());
    // A child that never assembled a prompt, or an unloaded one whose history is gone.
    expect(harness.assembledTools('child')).toBeNull();
  });

  it('prefers the newest assembly after a permission change', () => {
    const store = new InMemoryHarnessStore();
    store.put(assembled('child', 'task-1', ['wr_run'], 10));
    // A later round assembled with a smaller grant: the old list is not the current answer.
    store.put(assembled('child', 'task-2', ['wr_run', 'workspace_file_list'], 20));
    const harness = harnessWith(store);
    expect(harness.assembledTools('child')).toMatchObject({
      tools: ['wr_run', 'workspace_file_list'],
      taskId: 'task-2',
      assembledAt: 20,
    });
  });

  it('finds the newest assembly beyond the first page after a restart', () => {
    const store = new InMemoryHarnessStore();
    for (let i = 1; i <= 1100; i += 1) store.put(assembled('child', `task-${i}`, [`tool-${i}`], i));
    expect(harnessWith(store).assembledTools('child')).toMatchObject({
      tools: ['tool-1100'],
      taskId: 'task-1100',
      assembledAt: 1100,
      source: 'persisted',
    });
  });

  it('prefers the live plan while this process still holds the Session', () => {
    const store = new InMemoryHarnessStore();
    store.put(assembled('child', 'task-1', ['wr_run'], 10));
    const harness = harnessWith(store);
    // The live plan is what the child is actually running with now.
    (harness as unknown as { plans: Map<string, unknown> }).plans.set('child', {
      toolNames: ['browser_click'],
      content: { taskId: 'task-2' },
      profile: { id: 'p', version: 1, role: 'workspace' },
      skills: [],
    });
    expect(harness.assembledTools('child')).toMatchObject({
      tools: ['browser_click'],
      source: 'live',
      taskId: 'task-2',
    });
  });
});
