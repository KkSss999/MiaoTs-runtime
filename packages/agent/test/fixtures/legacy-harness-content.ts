// Synthetic pinned catalog. It exercises historical composition without shipping a host's prompts.
export const BUNDLED_HARNESS_CONTENT = {
  schemaVersion: 1,
  instructions: [
    {
      id: 'base',
      description: 'Pinned historical instructions',
      text: 'Pinned historical host instructions.',
      source: 'test/fixtures/legacy-harness-content.ts',
      requiresTools: [],
      dependsOn: [],
    },
  ],
  profiles: [
    {
      id: 'fixture.manager',
      role: 'manager',
      version: 16,
      source: 'test/fixtures/legacy-harness-content.ts',
      instructions: ['base'],
      contexts: ['workspace', 'task-state', 'pending-reports'],
      skills: ['browser', 'files', 'product-business'],
    },
  ],
} as const;
