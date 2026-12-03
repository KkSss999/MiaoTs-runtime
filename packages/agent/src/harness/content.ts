import { z } from 'zod';
import { contextHash } from '../context/fingerprint';
import type { HarnessRole } from './types';
const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
const source = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (value) => !value.startsWith('/') && !value.split('/').includes('..'),
    'Source must be a repository-relative path',
  );
const instruction = z
  .object({
    id,
    description: z.string().min(1),
    text: z.string().min(1),
    source,
    requiresTools: z.array(z.string().min(1)).default([]),
    dependsOn: z.array(id).default([]),
  })
  .strict();
const profile = z
  .object({
    id: z.string().min(1),
    role: id,
    version: z.number().int().positive(),
    source,
    instructions: z.array(id),
    contexts: z.array(id),
    skills: z.array(id),
  })
  .strict();
export const HarnessCatalogSchema = z
  .object({
    schemaVersion: z.literal(1),
    instructions: z.array(instruction).min(1),
    profiles: z.array(profile).min(1),
  })
  .strict();
export type HarnessInstruction = z.infer<typeof instruction>;
export type HarnessProfileDefinition = z.infer<typeof profile>;
export type HarnessCatalogDocument = z.infer<typeof HarnessCatalogSchema>;
export interface HarnessSourceReference {
  id: string;
  source: string;
  revision: string;
  description: string;
}
const unique = (values: readonly string[], label: string) => {
  if (new Set(values).size !== values.length) throw new Error('HARNESS_DUPLICATE: ' + label);
};
/** Validated consumer authoring catalog. No disk access, dynamic evaluation or authority grants. */
export class HarnessContentCatalog {
  private readonly document: HarnessCatalogDocument;
  readonly revision: string;
  constructor(input: unknown) {
    this.document = HarnessCatalogSchema.parse(input);
    unique(
      this.document.instructions.map((v) => v.id),
      'instructions',
    );
    unique(
      this.document.profiles.map((v) => v.role),
      'profile role',
    );
    unique(
      this.document.profiles.map((v) => v.id),
      'profile id',
    );
    for (const row of this.document.instructions) {
      unique(row.dependsOn, row.id + ' dependencies');
      unique(row.requiresTools, row.id + ' tools');
      this.expand([row.id]);
    }
    for (const row of this.document.profiles) {
      unique(row.instructions, row.role + ' instructions');
      unique(row.contexts, row.role + ' contexts');
      unique(row.skills, row.role + ' skills');
      this.expand(row.instructions);
    }
    this.revision = contextHash(this.document);
  }
  export(): HarnessCatalogDocument {
    return structuredClone(this.document);
  }
  instruction(id: string): HarnessInstruction {
    const row = this.document.instructions.find((row) => row.id === id);
    if (!row) throw new Error('HARNESS_INSTRUCTION_NOT_FOUND: ' + id);
    return structuredClone(row);
  }
  hasProfile(role: HarnessRole): boolean {
    return this.document.profiles.some((row) => row.role === role);
  }
  profile(role: HarnessRole): HarnessProfileDefinition {
    const row = this.document.profiles.find((row) => row.role === role);
    if (!row) throw new Error('HARNESS_PROFILE_NOT_FOUND: ' + role);
    return structuredClone(row);
  }
  list(): {
    revision: string;
    instructions: HarnessSourceReference[];
    profiles: HarnessProfileDefinition[];
  } {
    return {
      revision: this.revision,
      instructions: this.document.instructions.map((row) => this.reference(row)),
      profiles: structuredClone(this.document.profiles),
    };
  }
  reference(row: HarnessInstruction): HarnessSourceReference {
    return {
      id: row.id,
      source: row.source,
      revision: contextHash(row),
      description: row.description,
    };
  }
  expand(ids: readonly string[]): HarnessInstruction[] {
    const done = new Set<string>(),
      visiting = new Set<string>(),
      result: HarnessInstruction[] = [];
    const visit = (id: string) => {
      if (visiting.has(id)) throw new Error('HARNESS_DEPENDENCY_CYCLE: ' + id);
      if (done.has(id)) return;
      const row = this.instruction(id);
      visiting.add(id);
      for (const dependency of row.dependsOn) visit(dependency);
      visiting.delete(id);
      done.add(id);
      result.push(row);
    };
    for (const id of ids) visit(id);
    return result;
  }
  resolve(role: HarnessRole, tools?: readonly string[]) {
    const profile = this.profile(role),
      available = tools ? new Set(tools) : null,
      excluded: Array<{
        id: string;
        reason: string;
      }> = [],
      selected: HarnessInstruction[] = [];
    for (const row of this.expand(profile.instructions)) {
      const missing = available ? row.requiresTools.filter((tool) => !available.has(tool)) : [];
      const dependency = row.dependsOn.find((id) => excluded.some((v) => v.id === id));
      if (missing.length || dependency)
        excluded.push({
          id: row.id,
          reason: missing.length
            ? 'Missing tools: ' + missing.join(', ')
            : 'Excluded instruction dependency: ' + dependency,
        });
      else selected.push(row);
    }
    return {
      profile,
      instructions: selected,
      references: selected.map((row) => this.reference(row)),
      excluded,
      text: selected.map((row) => row.text).join('\n\n'),
    };
  }
}
