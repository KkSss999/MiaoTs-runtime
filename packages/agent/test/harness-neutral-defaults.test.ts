import { describe, expect, it } from './vitest-compat';
import type { MiaoAgentEntity, MiaoAgentSession } from '../src/foundation/contracts';
import {
  harnessIdentity,
  resolveHarness,
  composeHarnessPrompt,
  type HarnessAssemblyContribution,
} from '../src/harness/compose';
import { OFFICIAL_HARNESS_CONTENT } from '../src/harness/profiles';
import { HarnessContentCatalog } from '../src/harness/content';
import { createHarnessSnapshot, readHarnessSnapshot } from '../src/harness/snapshot';
import { BUNDLED_HARNESS_CONTENT } from './fixtures/legacy-harness-content';
const LEGACY_PRODUCT_HARNESS_CONTENT = new HarnessContentCatalog(BUNDLED_HARNESS_CONTENT);
const LEGACY_PRODUCT_HARNESS_CONTRIBUTION: HarnessAssemblyContribution = {
  catalog: LEGACY_PRODUCT_HARNESS_CONTENT,
  identityRole: () => 'manager',
  selectSkills: () => [],
  omitBaseInstructions: true,
};

const session = { id: 'session', workspaceId: 'workspace', agentId: 'agent' } as MiaoAgentSession;
const owner = {
  id: 'agent',
  workspaceId: 'workspace',
  kind: 'worker',
  bindingId: null,
} as MiaoAgentEntity;

describe('neutral Harness defaults and pinned compatibility', () => {
  it('includes host limitations for the resolved tool set without adding them by default', () => {
    const identity = harnessIdentity(session, owner);
    const neutral = resolveHarness({ identity, toolNames: ['reader'] });
    expect(neutral.limitations).toEqual([]);
    const plan = resolveHarness({
      identity,
      toolNames: ['reader'],
      canSeeImages: false,
      contribution: {
        limitations: ({ toolNames, canSeeImages }) =>
          toolNames.includes('reader') && !canSeeImages ? ['Host limitation'] : [],
      },
    });
    expect(plan.limitations).toEqual(['Host limitation']);
    expect(composeHarnessPrompt('base', plan)).toContain('Host limitation');
  });
  it('prepares a basic Agent without a Store binding, Skills, MEMAIN or product instructions', () => {
    const identity = harnessIdentity(session, owner);
    const plan = resolveHarness({
      identity,
      toolNames: ['extension_read'],
      definitions: [{ name: 'extension_read', parameters: { type: 'object' } }],
    });
    expect(identity).toMatchObject({ role: 'workspace', agentId: 'agent', storeId: null });
    expect(plan.profile.id).toBe('miao.agent');
    expect(plan.content?.contexts).toEqual([]);
    expect(plan.skills).toEqual([]);
    expect(plan.toolNames).toEqual(['extension_read']);
    const prompt = composeHarnessPrompt('Host base instruction.', plan);
    expect(prompt).toContain('Host base instruction.');
    expect(prompt).not.toMatch(/Vendlinc|MEMAIN|8069|merchant|commerce|store Agent/i);
    expect(OFFICIAL_HARNESS_CONTENT.list().profiles.map((profile) => profile.role)).toEqual([
      'workspace',
    ]);
  });

  it('seals and reads the neutral schemaVersion 1 snapshot without manufacturing optional providers', () => {
    const snapshot = createHarnessSnapshot({
      catalog: OFFICIAL_HARNESS_CONTENT.export(),
      skills: [],
      contextVersions: {},
    });
    expect(readHarnessSnapshot(snapshot)).toEqual(snapshot);
    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.contextVersions).toEqual({});
  });

  it('retains old snapshot bytes, exact profile role and historical base composition', () => {
    const snapshot = createHarnessSnapshot({
      catalog: LEGACY_PRODUCT_HARNESS_CONTENT.export(),
      skills: [
        ...['browser', 'files'].map((id) => ({
          id,
          name: `Historical ${id} fixture`,
          description: 'Frozen external skill fixture for historical restore only.',
          tools: [],
          content: `Host-owned historical ${id} fixture.`,
          version: 1,
        })),
        {
          id: 'product-business',
          name: 'Legacy product business',
          description: 'Frozen external skill snapshot for historical restore only.',
          tools: [],
          content: 'Host-owned historical skill.',
          version: 1,
        },
      ],
      contextVersions: {
        workspace: 1,
        'task-state': 1,
        'pending-reports': 1,
      },
    });
    const recovered = readHarnessSnapshot(snapshot);
    expect(recovered).toEqual(snapshot);
    const identity = { ...harnessIdentity(session, owner), legacyRole: 'manager' as const };
    const { identityRole: _explicitRole, ...legacyAdapters } = LEGACY_PRODUCT_HARNESS_CONTRIBUTION;
    const plan = resolveHarness({
      identity,
      catalog: new HarnessContentCatalog(recovered.catalog),
      skills: recovered.skills,
      snapshot: { taskId: 'old-task', revision: recovered.revision },
      toolNames: [],
      contribution: legacyAdapters,
    });
    expect(plan.identity.role).toBe('manager');
    expect(plan.profile.id).toBe('fixture.manager');
    expect(plan.content?.legacyComposition).toBe(true);
    const prompt = composeHarnessPrompt('NEW DEFAULT MUST NOT REPLACE PINNED CONTENT', plan);
    expect(prompt).toContain('Pinned historical host instructions.');
    expect(prompt).not.toContain('NEW DEFAULT MUST NOT REPLACE PINNED CONTENT');
  });

  it("pins any consumer's historical role without knowing its profile naming", () => {
    // A catalog whose profile ids carry no framework-known prefix: the Host declares the legacy
    // role, and the framework must pin it exactly as it would for any other consumer.
    const catalog = new HarnessContentCatalog({
      schemaVersion: 1,
      instructions: [
        {
          id: 'base',
          description: 'Pinned base',
          text: 'Pinned historical base.',
          source: 'test/fixtures/acme-harness-content.ts',
        },
      ],
      profiles: [
        {
          id: 'acme.manager',
          role: 'manager',
          version: 4,
          source: 'test/fixtures/acme-harness-content.ts',
          instructions: ['base'],
          contexts: [],
          skills: [],
        },
        {
          id: 'miao.agent',
          role: 'workspace',
          version: 1,
          source: 'test/fixtures/acme-harness-content.ts',
          instructions: ['base'],
          contexts: [],
          skills: [],
        },
      ],
    });
    const snapshot = { taskId: 'old-task', revision: 'revision' };
    const pinned = resolveHarness({
      identity: { ...harnessIdentity(session, owner), legacyRole: 'manager' },
      catalog,
      snapshot,
      toolNames: [],
    });
    expect(pinned.identity.role).toBe('manager');
    expect(pinned.profile.id).toBe('acme.manager');
    expect(pinned.content?.legacyComposition).toBe(true);
    // Without the Host declaring a legacy role, the current default wins as usual.
    const current = resolveHarness({
      identity: harnessIdentity(session, owner),
      catalog,
      snapshot,
      toolNames: [],
    });
    expect(current.identity.role).toBe('workspace');
    expect(current.profile.id).toBe('miao.agent');
    expect(current.content?.legacyComposition).toBeUndefined();
  });

  it('applies product role gates only through an explicitly supplied contribution', () => {
    const identity = { ...harnessIdentity(session, owner), legacyRole: 'manager' as const };
    const generic = resolveHarness({ identity, toolNames: ['host_agents_list'] });
    expect(generic.identity.role).toBe('workspace');
    expect(generic.profile.id).toBe('miao.agent');
    const product = resolveHarness({
      identity,
      toolNames: ['host_agents_list'],
      contribution: LEGACY_PRODUCT_HARNESS_CONTRIBUTION,
    });
    expect(product.identity.role).toBe('manager');
    expect(product.profile.id).toBe('fixture.manager');
    expect(product.toolNames).toContain('host_agents_list');
  });
});

it('passes only the bound Session model image capability to the Host tool policy', () => {
  const identity = harnessIdentity(session, owner);
  const seen: boolean[] = [];
  const contribution: HarnessAssemblyContribution = {
    toolPolicy: (_name, _identity, options) => {
      seen.push(options.canSeeImages);
      return options.canSeeImages ? {} : { reason: 'Image input unavailable' };
    },
  };
  expect(resolveHarness({ identity, toolNames: ['observe'], contribution }).toolNames).toEqual([]);
  expect(
    resolveHarness({ identity, toolNames: ['observe'], contribution, canSeeImages: true })
      .toolNames,
  ).toEqual(['observe']);
  expect(seen).toEqual([false, true]);
});
