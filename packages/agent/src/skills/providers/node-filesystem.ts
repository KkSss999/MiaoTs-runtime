import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type {
  SkillProvider,
  SkillProviderContext,
  SkillSummary,
} from '../../foundation/skills/provider';
import { parseSkillMarkdown } from '../../foundation/skills/markdown';
import type { MiaoSkill } from '../../foundation/skills/skill';
import { isWithin } from '../../context/path-scope';

/** A filesystem root selected by the trusted Host, not by model input. */
export interface SkillFilesystemRoot {
  readonly id: string;
  /** Workspace roots resolve under `scopeRoot`; host roots must be absolute. */
  readonly path: string;
  readonly scope: 'workspace' | 'host';
  /** Workspace content is ignored unless the Host's per-workspace trust check approves it. */
  readonly projectTrust?: (context: SkillProviderContext) => boolean | Promise<boolean>;
}

export interface NodeSkillFilesystemProviderOptions {
  readonly id?: string;
  /** Root order is precedence order; earlier skills win name/id collisions. */
  readonly roots: readonly SkillFilesystemRoot[];
}

interface SkillLocator {
  readonly rootId: string;
  readonly path: string;
}

/**
 * Local Agent Skills adapter. It follows the current Node process user's file
 * permissions; it is not an OS sandbox. Workspace roots require an explicit
 * trusted=true decision from the Host before any files are discovered.
 */
export class NodeSkillFilesystemProvider implements SkillProvider {
  readonly id: string;
  private readonly roots: readonly SkillFilesystemRoot[];

  constructor(options: NodeSkillFilesystemProviderOptions) {
    this.id = options.id ?? 'filesystem';
    if (!this.id.trim()) throw new Error('SKILL_PROVIDER_ID_INVALID');
    const ids = new Set<string>();
    for (const root of options.roots) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(root.id) || ids.has(root.id))
        throw new Error('SKILL_FILESYSTEM_ROOT_ID_INVALID');
      if (root.scope === 'host' && !path.isAbsolute(root.path))
        throw new Error('SKILL_FILESYSTEM_HOST_ROOT_MUST_BE_ABSOLUTE');
      if (root.scope === 'workspace' && path.isAbsolute(root.path))
        throw new Error('SKILL_FILESYSTEM_WORKSPACE_ROOT_MUST_BE_RELATIVE');
      ids.add(root.id);
    }
    this.roots = options.roots.map((root) => ({ ...root }));
  }

  async discover(context: SkillProviderContext): Promise<{
    skills: readonly SkillSummary[];
    issues: readonly { source: string; issue: string }[];
  }> {
    this.checkAbort(context);
    const skills: SkillSummary[] = [];
    const issues: Array<{ source: string; issue: string }> = [];
    for (const root of this.roots) {
      if (!(await this.isTrusted(root, context))) {
        issues.push({ source: root.id, issue: 'SKILL_PROJECT_UNTRUSTED' });
        continue;
      }
      const directory = this.rootPath(root, context);
      if (!directory) continue;
      await this.assertRootScope(root, directory, context);
      const rootSkills: SkillSummary[] = [];
      const candidates = await this.entries(directory, context);
      for (const relativeFile of candidates) {
        const source = `${root.id}/${relativeFile.split(path.sep).join('/')}`;
        try {
          const definition = await this.readFromRoot(
            root,
            directory,
            relativeFile,
            source,
            context,
          );
          const { content: _content, ...summary } = definition;
          rootSkills.push({
            ...summary,
            locator: this.encodeLocator({
              rootId: root.id,
              path: relativeFile.split(path.sep).join('/'),
            }),
          });
        } catch (error) {
          this.checkAbort(context);
          const code =
            error instanceof Error && error.message.startsWith('SKILL_')
              ? error.message.split(':', 1)[0]
              : 'SKILL_READ_FAILED';
          issues.push({ source, issue: code });
        }
      }
      if (await this.isTrusted(root, context)) skills.push(...rootSkills);
      else issues.push({ source: root.id, issue: 'SKILL_PROJECT_UNTRUSTED' });
    }
    this.checkAbort(context);
    return { skills, issues };
  }

  async load(
    input: SkillProviderContext & { readonly skill: SkillSummary },
  ): Promise<MiaoSkill | undefined> {
    this.checkAbort(input);
    if (input.skill.providerId !== this.id) throw new Error('SKILL_PROVIDER_LOCATOR_INVALID');
    const locator = input.skill.locator ? this.decodeLocator(input.skill.locator) : undefined;
    const rootId = locator?.rootId;
    const relativeFile = locator?.path;
    const root = this.roots.find((candidate) => candidate.id === rootId);
    if (!root || !relativeFile) throw new Error('SKILL_PROVIDER_LOCATOR_INVALID');
    if (!(await this.isTrusted(root, input))) throw new Error('SKILL_PROJECT_UNTRUSTED');
    const directory = this.rootPath(root, input);
    if (!directory) return undefined;
    const source = `${root.id}/${relativeFile.split(path.sep).join('/')}`;
    return this.readFromRoot(root, directory, relativeFile, source, input, input.skill.locator);
  }

  private rootPath(root: SkillFilesystemRoot, context: SkillProviderContext): string | undefined {
    if (root.scope === 'host') return path.resolve(root.path);
    if (!context.scopeRoot) return undefined;
    const scopeRoot = path.resolve(context.scopeRoot);
    const target = path.resolve(scopeRoot, root.path);
    if (!isWithin(scopeRoot, target)) throw new Error('SKILL_FILESYSTEM_ROOT_ESCAPE');
    return target;
  }

  private async assertRootScope(
    root: SkillFilesystemRoot,
    directory: string,
    context: SkillProviderContext,
  ): Promise<void> {
    this.checkAbort(context);
    if (root.scope !== 'workspace') return;
    try {
      const [canonicalScope, canonicalRoot] = await Promise.all([
        realpath(path.resolve(context.scopeRoot!)),
        realpath(directory),
      ]);
      this.checkAbort(context);
      if (!isWithin(canonicalScope, canonicalRoot)) throw new Error('SKILL_FILESYSTEM_ROOT_ESCAPE');
    } catch (error) {
      this.checkAbort(context);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async isTrusted(
    root: SkillFilesystemRoot,
    context: SkillProviderContext,
  ): Promise<boolean> {
    this.checkAbort(context);
    const trusted =
      root.scope === 'host' ||
      (root.projectTrust ? (await root.projectTrust(context)) === true : false);
    this.checkAbort(context);
    return trusted;
  }

  /** One-level discovery matches portable Agent Skills roots and avoids package-tree walks. */
  private async entries(directory: string, context: SkillProviderContext): Promise<string[]> {
    this.checkAbort(context);
    let records;
    try {
      records = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      this.checkAbort(context);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    this.checkAbort(context);
    const files: string[] = [];
    for (const entry of records.sort((a, b) => a.name.localeCompare(b.name))) {
      this.checkAbort(context);
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (entry.isFile() && entry.name.endsWith('.md')) files.push(entry.name);
      if (!entry.isDirectory()) continue;
      const instruction = path.join(entry.name, 'SKILL.md');
      try {
        const stat = await lstat(path.join(directory, instruction));
        this.checkAbort(context);
        if (stat.isFile() && !stat.isSymbolicLink()) files.push(instruction);
      } catch (error) {
        this.checkAbort(context);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    this.checkAbort(context);
    return files;
  }

  private async readFromRoot(
    root: SkillFilesystemRoot,
    directory: string,
    relativeFile: string,
    source: string,
    context: SkillProviderContext,
    locator?: string,
  ): Promise<MiaoSkill> {
    if (!(await this.isTrusted(root, context))) throw new Error('SKILL_PROJECT_UNTRUSTED');
    if (!this.validRelativeFile(relativeFile.split(path.sep).join('/')))
      throw new Error('SKILL_PROVIDER_LOCATOR_INVALID');
    const target = path.resolve(directory, relativeFile);
    if (!isWithin(directory, target)) throw new Error('SKILL_FILESYSTEM_PATH_ESCAPE');
    const stat = await lstat(target);
    this.checkAbort(context);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('SKILL_RESOURCE_NOT_REGULAR_FILE');
    const [canonicalRoot, canonicalTarget] = await Promise.all([
      realpath(directory),
      realpath(target),
    ]);
    this.checkAbort(context);
    if (!isWithin(canonicalRoot, canonicalTarget))
      throw new Error('SKILL_FILESYSTEM_SYMLINK_ESCAPE');
    if (root.scope === 'workspace') {
      const canonicalScope = await realpath(path.resolve(context.scopeRoot!));
      this.checkAbort(context);
      if (!isWithin(canonicalScope, canonicalRoot)) throw new Error('SKILL_FILESYSTEM_ROOT_ESCAPE');
    }
    if (!(await this.isTrusted(root, context))) throw new Error('SKILL_PROJECT_UNTRUSTED');
    const content = await readFile(canonicalTarget, { encoding: 'utf8', signal: context.signal });
    if (!(await this.isTrusted(root, context))) throw new Error('SKILL_PROJECT_UNTRUSTED');
    const definition = parseSkillMarkdown(content, source);
    this.checkAbort(context);
    return {
      ...definition,
      providerId: this.id,
      locator:
        locator ??
        this.encodeLocator({ rootId: root.id, path: relativeFile.split(path.sep).join('/') }),
    };
  }

  private checkAbort(context: SkillProviderContext): void {
    context.signal?.throwIfAborted();
  }

  private encodeLocator(value: SkillLocator): string {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
  }

  private validRelativeFile(value: string): boolean {
    if (!value || value.includes('\0') || path.isAbsolute(value) || value.includes('\\'))
      return false;
    const parts = value.split('/');
    if (
      parts.some(
        (part) =>
          !part || part === '.' || part === '..' || part.startsWith('.') || part === 'node_modules',
      )
    )
      return false;
    return (
      (parts.length === 1 && parts[0].endsWith('.md')) ||
      (parts.length === 2 && parts[1] === 'SKILL.md')
    );
  }

  private decodeLocator(value: string): SkillLocator | undefined {
    try {
      const result = JSON.parse(
        Buffer.from(value, 'base64url').toString('utf8'),
      ) as Partial<SkillLocator>;
      if (
        !result ||
        typeof result.rootId !== 'string' ||
        typeof result.path !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(result.rootId) ||
        !this.validRelativeFile(result.path)
      )
        return undefined;
      return result as SkillLocator;
    } catch {
      return undefined;
    }
  }
}

export function createNodeSkillFilesystemProvider(
  options: NodeSkillFilesystemProviderOptions,
): SkillProvider {
  return new NodeSkillFilesystemProvider(options);
}
