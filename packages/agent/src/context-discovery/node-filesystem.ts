import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type {
  ContextSourceFileSnapshot,
  ContextSourceRootSnapshot,
  ContextSourceStateSnapshot,
  ContextSourcesSnapshot,
} from '../contracts/context';
import {
  ContextDiscoveryError,
  contextFileHash,
  truncateUtf8,
  validateContextDiscoveryOptions,
  type ContextDiscoveryOptions,
  type ContextSourceRoot,
  type ResolvedContextSource,
} from '../context/discovery';
import { estimateTextTokens } from '../context/estimate';
import { contextHash } from '../context/fingerprint';
import { isWithin, normalizeRelativePath } from '../context/path-scope';

export interface ContextDiscoveryInput {
  workspaceId: string;
  sessionId: string;
  agentId: string | null;
  /** Absolute Host scope root, required for workspace roots. */
  scopeRoot?: string;
  signal?: AbortSignal;
}

interface RootResolution {
  readonly lexical: string;
  readonly real: string;
  readonly state: ContextSourceRootSnapshot;
}

interface DirectoryPlan {
  readonly directories: readonly string[];
  readonly scopeReal: string;
}

const MAX_UTF8_BYTES = 4;
const BINARY_SNIFF_BYTES = 8_192;

function abort(input: ContextDiscoveryInput): void {
  input.signal?.throwIfAborted();
}

function reason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR'
    ? 'NOT_FOUND'
    : code === 'EACCES' || code === 'EPERM'
      ? 'UNREADABLE'
      : 'READ_FAILED';
}

function decodePrefix(data: Uint8Array): string | undefined {
  for (let end = data.length; end >= Math.max(0, data.length - MAX_UTF8_BYTES); end -= 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, end));
    } catch {
      // The cut may have landed inside a multi-byte sequence; try one byte shorter.
    }
  }
  return undefined;
}

function decodeFull(data: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
}

function isDirectoryStat(value: { isFile(): boolean; isDirectory(): boolean }): boolean {
  return value.isDirectory();
}

/**
 * Node filesystem adapter for consumer-defined context files.
 *
 * It follows the current process user's permissions; it is not an OS sandbox.
 * Workspace roots require an exact `projectTrust === true` decision before any
 * file content is read.
 */
export class NodeContextDiscovery {
  constructor(private readonly options?: ContextDiscoveryOptions) {}

  async discover(input: ContextDiscoveryInput): Promise<ContextSourcesSnapshot> {
    const normalized = validateContextDiscoveryOptions(this.options);
    const entries: ContextSourceFileSnapshot[] = [];
    const sources: ContextSourceStateSnapshot[] = [];
    const seen = new Map<string, { sourceId: string; rootId: string; relativePath: string }>();
    const ordered = [...normalized.sources].sort(
      (left, right) =>
        left.providerOrder - right.providerOrder ||
        left.definition.id.localeCompare(right.definition.id),
    );

    for (const source of ordered) {
      abort(input);
      // A given source configuration owns one sequence, independent of roots.
      let sequence = 0;
      const rootStates: ContextSourceRootSnapshot[] = [];
      if ((source.definition.discovery ?? 'off') === 'off') {
        for (const rootId of source.definition.rootIds)
          rootStates.push({ rootId, status: 'excluded', reason: 'DISCOVERY_OFF' });
        sources.push(this.sourceState(source, rootStates, 'excluded', 'DISCOVERY_OFF'));
        continue;
      }

      const boundary = await this.resolveBoundary(source, input);
      let activeRoots = 0;
      for (const rootId of source.definition.rootIds) {
        abort(input);
        const resolved = await this.resolveRoot(normalized.roots.get(rootId)!, input);
        if (!resolved) {
          rootStates.push({ rootId, status: 'excluded', reason: 'PROJECT_UNTRUSTED' });
          continue;
        }
        if (resolved.state.status === 'excluded') {
          rootStates.push(resolved.state);
          continue;
        }
        try {
          const plan = await this.directoryPlan(source, resolved, boundary, input);
          activeRoots += 1;
          rootStates.push({ rootId, status: 'active', reason: null });
          for (const directory of plan.directories) {
            abort(input);
            sequence = await this.discoverDirectory({
              source,
              rootId,
              directory,
              scopeReal: plan.scopeReal,
              seen,
              entries,
              sequence,
              input,
            });
          }
        } catch (error) {
          if (error instanceof ContextDiscoveryError) throw error;
          rootStates.push({ rootId, status: 'excluded', reason: reason(error) });
        }
      }
      const status = activeRoots > 0 ? 'active' : 'excluded';
      sources.push(
        this.sourceState(source, rootStates, status, activeRoots > 0 ? null : 'NO_ACTIVE_ROOTS'),
      );
    }

    const snapshot = { sources, files: entries };
    return { ...snapshot, revision: contextHash(snapshot) };
  }

  private sourceState(
    source: ResolvedContextSource,
    roots: readonly ContextSourceRootSnapshot[],
    status: 'active' | 'excluded',
    why: string | null,
  ): ContextSourceStateSnapshot {
    return {
      sourceId: source.definition.id,
      rootIds: [...source.definition.rootIds],
      discovery: source.definition.discovery ?? 'off',
      assembly: source.definition.assembly,
      order: source.order,
      status,
      reason: why,
      roots,
    };
  }

  private async resolveBoundary(
    source: ResolvedContextSource,
    input: ContextDiscoveryInput,
  ): Promise<string | undefined> {
    if ((source.definition.discovery ?? 'off') !== 'parents') return undefined;
    const boundary = source.definition.boundary!;
    abort(input);
    let real: string;
    try {
      const info = await stat(boundary);
      if (!isDirectoryStat(info))
        throw new ContextDiscoveryError(
          'CONTEXT_DISCOVERY_BOUNDARY_INVALID',
          `Source ${source.definition.id} boundary is not a directory.`,
        );
      real = await realpath(boundary);
    } catch (error) {
      if (error instanceof ContextDiscoveryError) throw error;
      throw new ContextDiscoveryError(
        'CONTEXT_DISCOVERY_BOUNDARY_INVALID',
        `Source ${source.definition.id} boundary is unavailable: ${reason(error)}.`,
      );
    }
    abort(input);
    return real;
  }

  private async resolveRoot(
    root: ContextSourceRoot,
    input: ContextDiscoveryInput,
  ): Promise<RootResolution | undefined> {
    abort(input);
    if (root.scope === 'workspace') {
      if (!input.scopeRoot || !path.isAbsolute(input.scopeRoot))
        return {
          lexical: '',
          real: '',
          state: { rootId: root.id, status: 'excluded', reason: 'SCOPE_ROOT_UNAVAILABLE' },
        };
      const scopeRoot = path.resolve(input.scopeRoot);
      let trusted = false;
      try {
        trusted = root.projectTrust
          ? (await root.projectTrust({
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              agentId: input.agentId,
              scopeRoot,
              signal: input.signal,
            })) === true
          : false;
      } catch {
        trusted = false;
      }
      abort(input);
      if (!trusted) return undefined;
      const lexical = path.resolve(scopeRoot, root.path);
      if (!isWithin(scopeRoot, lexical))
        throw new ContextDiscoveryError(
          'CONTEXT_DISCOVERY_ROOT_PATH_INVALID',
          `Workspace root ${root.id} escapes the Host scope root.`,
        );
      let scopeReal: string;
      let real: string;
      try {
        [scopeReal, real] = await Promise.all([realpath(scopeRoot), realpath(lexical)]);
      } catch (error) {
        return {
          lexical,
          real: '',
          state: { rootId: root.id, status: 'excluded', reason: reason(error) },
        };
      }
      if (!isWithin(scopeReal, real))
        throw new ContextDiscoveryError(
          'CONTEXT_DISCOVERY_ROOT_PATH_INVALID',
          `Workspace root ${root.id} resolves outside the Host scope root.`,
        );
      let info;
      try {
        info = await stat(real);
      } catch (error) {
        return {
          lexical,
          real,
          state: { rootId: root.id, status: 'excluded', reason: reason(error) },
        };
      }
      if (!isDirectoryStat(info))
        return {
          lexical,
          real,
          state: { rootId: root.id, status: 'excluded', reason: 'NOT_A_DIRECTORY' },
        };
      return { lexical, real, state: { rootId: root.id, status: 'active', reason: null } };
    }

    const lexical = path.resolve(root.path);
    let real: string;
    let info;
    try {
      [real, info] = await Promise.all([realpath(lexical), stat(lexical)]);
    } catch (error) {
      return {
        lexical,
        real: '',
        state: { rootId: root.id, status: 'excluded', reason: reason(error) },
      };
    }
    if (!isDirectoryStat(info))
      return {
        lexical,
        real,
        state: { rootId: root.id, status: 'excluded', reason: 'NOT_A_DIRECTORY' },
      };
    return { lexical, real, state: { rootId: root.id, status: 'active', reason: null } };
  }

  private async directoryPlan(
    source: ResolvedContextSource,
    root: RootResolution,
    boundary: string | undefined,
    input: ContextDiscoveryInput,
  ): Promise<DirectoryPlan> {
    abort(input);
    if (boundary) {
      if (!isWithin(boundary, root.real))
        throw new ContextDiscoveryError(
          'CONTEXT_DISCOVERY_BOUNDARY_INVALID',
          `Source ${source.definition.id} boundary does not contain root ${root.state.rootId}.`,
        );
      const depth = source.definition.maxDepth;
      const directories: string[] = [root.real];
      let current = root.real;
      for (let step = 1; depth === undefined || step <= depth; step += 1) {
        if (current === boundary) break;
        const parent = path.dirname(current);
        if (parent === current || !isWithin(boundary, parent)) break;
        directories.push(parent);
        current = parent;
        if (current === boundary) break;
      }
      const outerFirst = directories.reverse();
      for (const directory of outerFirst) {
        const real = await realpath(directory);
        abort(input);
        if (!isWithin(boundary, real))
          throw new ContextDiscoveryError(
            'CONTEXT_DISCOVERY_BOUNDARY_INVALID',
            `Source ${source.definition.id} parent directory escapes its boundary.`,
          );
      }
      return { directories: outerFirst, scopeReal: boundary };
    }
    return { directories: [root.real], scopeReal: root.real };
  }

  private async discoverDirectory(input: {
    source: ResolvedContextSource;
    rootId: string;
    directory: string;
    scopeReal: string;
    seen: Map<string, { sourceId: string; rootId: string; relativePath: string }>;
    entries: ContextSourceFileSnapshot[];
    sequence: number;
    input: ContextDiscoveryInput;
  }): Promise<number> {
    const { source, rootId, directory, scopeReal, seen, entries } = input;
    let sequence = input.sequence;
    const names = source.definition.names;
    let sawExisting = false;
    let matchedIndex: number | undefined;

    for (let index = 0; index < names.length; index += 1) {
      abort(input.input);
      const name = names[index]!;
      const relativePath = normalizeRelativePath(name);
      const candidate = path.resolve(directory, name);
      if (!isWithin(directory, candidate)) {
        entries.push(this.skipped(source, rootId, relativePath, name, sequence++, 'PATH_ESCAPE'));
        sawExisting = true;
        continue;
      }
      let info;
      try {
        info = await stat(candidate);
      } catch (error) {
        if (reason(error) === 'NOT_FOUND') continue;
        entries.push(this.skipped(source, rootId, relativePath, name, sequence++, reason(error)));
        sawExisting = true;
        continue;
      }
      sawExisting = true;
      if (!info.isFile()) {
        entries.push(
          this.skipped(source, rootId, relativePath, name, sequence++, 'NOT_REGULAR_FILE'),
        );
        continue;
      }

      let target: string;
      try {
        target = await realpath(candidate);
      } catch (error) {
        entries.push(this.skipped(source, rootId, relativePath, name, sequence++, reason(error)));
        continue;
      }
      abort(input.input);
      if (!isWithin(scopeReal, target)) {
        entries.push(
          this.skipped(source, rootId, relativePath, name, sequence++, 'SYMLINK_ESCAPE'),
        );
        continue;
      }
      const duplicate = seen.get(target);
      if (duplicate) {
        if (duplicate.sourceId !== source.definition.id)
          throw new ContextDiscoveryError(
            'CONTEXT_DISCOVERY_DUPLICATE',
            `Context file ${relativePath} is claimed by sources ${duplicate.sourceId} and ${source.definition.id}.`,
          );
        entries.push(
          this.skipped(
            source,
            rootId,
            relativePath,
            name,
            sequence++,
            `DUPLICATE_REALPATH:${duplicate.rootId}/${duplicate.relativePath}`,
          ),
        );
        matchedIndex = index;
        break;
      }

      const read = await this.readFile(target, source.maxBytes, input.input);
      if (read.status !== 'included' && read.status !== 'truncated') {
        entries.push(this.skipped(source, rootId, relativePath, name, sequence++, read.reason));
        continue;
      }
      seen.set(target, { sourceId: source.definition.id, rootId, relativePath });
      entries.push({
        sourceId: source.definition.id,
        rootId,
        relativePath,
        matchedName: name,
        assembly: source.definition.assembly,
        order: sequence++,
        status: read.status,
        reason: null,
        contentHash: read.contentHash,
        bytes: read.bytes,
        originalBytes: read.originalBytes,
        estimatedTokens: read.estimatedTokens,
        content: read.content,
      });
      matchedIndex = index;
      break;
    }

    if (matchedIndex !== undefined) {
      for (const shadowed of names.slice(matchedIndex + 1))
        entries.push(
          this.skipped(
            source,
            rootId,
            normalizeRelativePath(shadowed),
            shadowed,
            sequence++,
            `SHADOWED_BY:${names[matchedIndex]!}`,
          ),
        );
    } else if (!sawExisting) {
      entries.push(
        this.skipped(
          source,
          rootId,
          normalizeRelativePath(names[0]!),
          null,
          sequence++,
          'NOT_FOUND',
        ),
      );
    }
    return sequence;
  }

  private skipped(
    source: ResolvedContextSource,
    rootId: string,
    relativePath: string,
    matchedName: string | null,
    order: number,
    reason: string,
  ): ContextSourceFileSnapshot {
    return {
      sourceId: source.definition.id,
      rootId,
      relativePath,
      matchedName,
      assembly: source.definition.assembly,
      order,
      status: 'skipped',
      reason,
      contentHash: null,
      bytes: null,
      originalBytes: null,
      estimatedTokens: null,
    };
  }

  private async readFile(
    target: string,
    maxBytes: number,
    input: ContextDiscoveryInput,
  ): Promise<
    | {
        status: 'included' | 'truncated';
        reason: '';
        content: string;
        contentHash: string;
        bytes: number;
        originalBytes: number;
        estimatedTokens: number;
      }
    | { status: 'skipped'; reason: string }
  > {
    abort(input);
    let handle: FileHandle;
    try {
      handle = await open(target, 'r');
    } catch (error) {
      return { status: 'skipped', reason: reason(error) };
    }
    try {
      const info = await handle.stat();
      const readLimit = Math.min(info.size, maxBytes + MAX_UTF8_BYTES);
      const buffer = Buffer.alloc(readLimit);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      abort(input);
      const data = buffer.subarray(0, bytesRead);
      if (data.subarray(0, BINARY_SNIFF_BYTES).includes(0))
        return { status: 'skipped', reason: 'BINARY_CONTENT' };
      const truncatedRead = info.size > bytesRead;
      const decoded = truncatedRead ? decodePrefix(data) : decodeFull(data);
      if (decoded === undefined) return { status: 'skipped', reason: 'INVALID_UTF8' };
      const text = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
      if (text.length === 0) return { status: 'skipped', reason: 'EMPTY' };
      const truncated = truncateUtf8(text, maxBytes, info.size);
      return {
        status: truncated.truncated ? 'truncated' : 'included',
        reason: '',
        content: truncated.text,
        contentHash: contextFileHash(truncated.text),
        bytes: truncated.bytes,
        originalBytes: info.size,
        estimatedTokens: estimateTextTokens(truncated.text),
      };
    } catch (error) {
      return { status: 'skipped', reason: reason(error) };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
