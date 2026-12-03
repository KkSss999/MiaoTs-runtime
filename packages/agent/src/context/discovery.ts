import path from 'node:path';
import type { ContextAssemblyRole, ContextSourceDiscoveryMode } from '../contracts/context';
import { contextHash } from './fingerprint';
import { isSafeRelativePath, isSafeRelativeRootPath } from './path-scope';

/** Default retained text per discovered file. Consumers may lower or raise it per source. */
export const DEFAULT_CONTEXT_FILE_MAX_BYTES = 262_144;
/** File sources assemble after the framework's live providers. */
export const CONTEXT_FILE_PROVIDER_ORDER_BASE = 1_000;

export type ContextDiscoveryCode =
  | 'CONTEXT_DISCOVERY_SOURCE_ID_DUPLICATE'
  | 'CONTEXT_DISCOVERY_ROOT_UNKNOWN'
  | 'CONTEXT_DISCOVERY_ROOT_ID_DUPLICATE'
  | 'CONTEXT_DISCOVERY_ROOT_PATH_INVALID'
  | 'CONTEXT_DISCOVERY_NAME_INVALID'
  | 'CONTEXT_DISCOVERY_BOUNDARY_INVALID'
  | 'CONTEXT_DISCOVERY_LIMIT_INVALID'
  | 'CONTEXT_DISCOVERY_DUPLICATE'
  | 'CONTEXT_DISCOVERY_REPLACE_CONFLICT';

/** Configuration errors fail Task preparation closed; per-file read problems do not. */
export class ContextDiscoveryError extends Error {
  constructor(
    readonly code: ContextDiscoveryCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'ContextDiscoveryError';
  }
}

export interface ContextSourceTrustInput {
  workspaceId: string;
  sessionId: string;
  agentId: string | null;
  scopeRoot: string;
  signal?: AbortSignal;
}

/** A filesystem root selected by the trusted Host, not by model input. */
export interface ContextSourceRoot {
  readonly id: string;
  readonly scope: 'host' | 'workspace';
  /** Host roots are absolute; workspace roots are relative to the Host scopeRoot. */
  readonly path: string;
  /** Required for workspace roots. Host roots are trusted directly. */
  readonly projectTrust?: (input: ContextSourceTrustInput) => boolean | Promise<boolean>;
}

export interface ContextSourceDefinition {
  /** Consumer-defined stable id, for example "project-rules". */
  readonly id: string;
  readonly description?: string;
  readonly rootIds: readonly string[];
  /**
   * Ordered candidate aliases. The first readable regular file per directory wins;
   * remaining names are shadowed. Declare multiple sources for independent files.
   */
  readonly names: readonly string[];
  /** Defaults to "off". */
  readonly discovery?: ContextSourceDiscoveryMode;
  /** Required for "parents". Absolute path that discovery must not cross. */
  readonly boundary?: string;
  /** Optional parent-step limit; 0 reads the root only. */
  readonly maxDepth?: number;
  readonly assembly: ContextAssemblyRole;
  /** Defaults to the source declaration index. */
  readonly order?: number;
  /** Per-source cap; defaults to ContextDiscoveryOptions.maxFileBytes. */
  readonly maxBytes?: number;
}

export interface ContextDiscoveryOptions {
  readonly roots: readonly ContextSourceRoot[];
  readonly sources: readonly ContextSourceDefinition[];
  readonly maxFileBytes?: number;
}

export interface ResolvedContextSource {
  readonly definition: ContextSourceDefinition;
  readonly order: number;
  readonly providerOrder: number;
  readonly maxBytes: number;
}

export interface ResolvedContextDiscovery {
  readonly roots: ReadonlyMap<string, ContextSourceRoot>;
  readonly sources: readonly ResolvedContextSource[];
  readonly maxFileBytes: number;
}

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const ASSEMBLY: readonly ContextAssemblyRole[] = ['instruction', 'replace-base', 'context'];
const DISCOVERY: readonly ContextSourceDiscoveryMode[] = ['off', 'root', 'parents'];

function fail(code: ContextDiscoveryCode, message: string): never {
  throw new ContextDiscoveryError(code, message);
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1)
    fail('CONTEXT_DISCOVERY_LIMIT_INVALID', `${field} must be a positive safe integer.`);
  return Number(value);
}

function finiteOrder(value: unknown, field: string): number {
  if (!Number.isFinite(value))
    fail('CONTEXT_DISCOVERY_LIMIT_INVALID', `${field} must be a finite number.`);
  return Number(value);
}

function absolutePath(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

function safeName(value: unknown, sourceId: string): string {
  if (typeof value !== 'string' || !isSafeRelativePath(value))
    fail(
      'CONTEXT_DISCOVERY_NAME_INVALID',
      `Source ${JSON.stringify(sourceId)} has an unsafe name or path: ${JSON.stringify(value)}.`,
    );
  return value;
}

function validateRoot(root: ContextSourceRoot): ContextSourceRoot {
  if (!root || typeof root !== 'object' || !ID.test(root.id))
    fail(
      'CONTEXT_DISCOVERY_ROOT_ID_DUPLICATE',
      'A context source root needs a stable id using letters, digits, ".", "_" or "-".',
    );
  if (!['host', 'workspace'].includes(root.scope))
    fail('CONTEXT_DISCOVERY_ROOT_PATH_INVALID', `Root ${root.id} has an invalid scope.`);
  if (typeof root.path !== 'string' || root.path.length === 0 || root.path.includes('\0'))
    fail('CONTEXT_DISCOVERY_ROOT_PATH_INVALID', `Root ${root.id} has an invalid path.`);
  if (root.scope === 'host') {
    if (!absolutePath(root.path))
      fail('CONTEXT_DISCOVERY_ROOT_PATH_INVALID', `Host root ${root.id} must be an absolute path.`);
  } else {
    if (absolutePath(root.path) || !isSafeRelativeRootPath(root.path))
      fail(
        'CONTEXT_DISCOVERY_ROOT_PATH_INVALID',
        `Workspace root ${root.id} must be a safe relative path.`,
      );
    if (root.projectTrust !== undefined && typeof root.projectTrust !== 'function')
      fail(
        'CONTEXT_DISCOVERY_ROOT_PATH_INVALID',
        `Root ${root.id} has an invalid projectTrust callback.`,
      );
  }
  return root;
}

/**
 * Validate and normalize the Host-owned discovery configuration.
 *
 * No filesystem access occurs here. Root existence, boundary ancestry and trust
 * are evaluated by the adapter at discovery time, before any file is read.
 */
export function validateContextDiscoveryOptions(
  options?: ContextDiscoveryOptions,
): ResolvedContextDiscovery {
  const maxFileBytes =
    options?.maxFileBytes === undefined
      ? DEFAULT_CONTEXT_FILE_MAX_BYTES
      : positiveInteger(options.maxFileBytes, 'maxFileBytes');
  if (!options) return { roots: new Map(), sources: [], maxFileBytes };
  if (!Array.isArray(options.roots) || !Array.isArray(options.sources))
    fail('CONTEXT_DISCOVERY_ROOT_PATH_INVALID', 'roots and sources must be arrays.');

  const roots = new Map<string, ContextSourceRoot>();
  for (const input of options.roots) {
    const root = validateRoot(input);
    if (roots.has(root.id))
      fail('CONTEXT_DISCOVERY_ROOT_ID_DUPLICATE', `Duplicate context source root: ${root.id}.`);
    roots.set(root.id, Object.freeze({ ...root }));
  }

  const sourceIds = new Set<string>();
  const sources = options.sources.map((input, index): ResolvedContextSource => {
    if (!input || typeof input !== 'object' || typeof input.id !== 'string' || !ID.test(input.id))
      fail(
        'CONTEXT_DISCOVERY_SOURCE_ID_DUPLICATE',
        'A context source needs a stable id using letters, digits, ".", "_" or "-".',
      );
    if (sourceIds.has(input.id))
      fail('CONTEXT_DISCOVERY_SOURCE_ID_DUPLICATE', `Duplicate context source: ${input.id}.`);
    sourceIds.add(input.id);
    if (!ASSEMBLY.includes(input.assembly))
      fail('CONTEXT_DISCOVERY_NAME_INVALID', `Source ${input.id} has an invalid assembly role.`);
    if (!Array.isArray(input.rootIds) || input.rootIds.length === 0)
      fail('CONTEXT_DISCOVERY_ROOT_UNKNOWN', `Source ${input.id} requires at least one root id.`);
    const rootIds = [...input.rootIds];
    if (new Set(rootIds).size !== rootIds.length)
      fail('CONTEXT_DISCOVERY_ROOT_UNKNOWN', `Source ${input.id} repeats a root id.`);
    for (const rootId of rootIds) {
      if (typeof rootId !== 'string' || !roots.has(rootId))
        fail(
          'CONTEXT_DISCOVERY_ROOT_UNKNOWN',
          `Source ${input.id} references unknown root: ${rootId}.`,
        );
    }
    if (!Array.isArray(input.names) || input.names.length === 0)
      fail('CONTEXT_DISCOVERY_NAME_INVALID', `Source ${input.id} requires at least one name.`);
    const names = input.names.map((name: unknown) => safeName(name, input.id));
    if (new Set(names).size !== names.length)
      fail('CONTEXT_DISCOVERY_NAME_INVALID', `Source ${input.id} repeats a name.`);
    const discovery = input.discovery ?? 'off';
    if (!DISCOVERY.includes(discovery))
      fail('CONTEXT_DISCOVERY_NAME_INVALID', `Source ${input.id} has an invalid discovery mode.`);
    if (discovery === 'parents') {
      if (
        typeof input.boundary !== 'string' ||
        !absolutePath(input.boundary) ||
        input.boundary.includes('\0')
      )
        fail(
          'CONTEXT_DISCOVERY_BOUNDARY_INVALID',
          `Source ${input.id} requires an absolute parent boundary.`,
        );
      if (
        input.maxDepth !== undefined &&
        (!Number.isSafeInteger(input.maxDepth) || input.maxDepth < 0)
      )
        fail('CONTEXT_DISCOVERY_LIMIT_INVALID', `Source ${input.id} has an invalid maxDepth.`);
    } else if (input.boundary !== undefined) {
      if (
        typeof input.boundary !== 'string' ||
        !absolutePath(input.boundary) ||
        input.boundary.includes('\0')
      )
        fail('CONTEXT_DISCOVERY_BOUNDARY_INVALID', `Source ${input.id} has an invalid boundary.`);
    }
    const order =
      input.order === undefined ? index : finiteOrder(input.order, `Source ${input.id} order`);
    const maxBytes =
      input.maxBytes === undefined
        ? maxFileBytes
        : positiveInteger(input.maxBytes, `Source ${input.id} maxBytes`);
    return Object.freeze({
      definition: Object.freeze({
        ...input,
        rootIds: Object.freeze(rootIds),
        names: Object.freeze(names),
        discovery,
      }),
      order,
      providerOrder: CONTEXT_FILE_PROVIDER_ORDER_BASE + order,
      maxBytes,
    });
  });

  return { roots, sources: Object.freeze(sources), maxFileBytes };
}

export interface TruncatedContextText {
  /** Retained text plus an explicit truncation marker when content was cut. */
  text: string;
  /** UTF-8 byte length of retained content, excluding the marker. */
  bytes: number;
  /** UTF-8 byte length of the complete supplied text. */
  encodedBytes: number;
  truncated: boolean;
}

const utf8 = new TextEncoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Cut valid UTF-8 text at a byte boundary. The marker is part of the pinned text
 * and therefore part of the content hash.
 */
export function truncateUtf8(
  text: string,
  maxBytes: number,
  originalBytes = utf8.encode(text).length,
): TruncatedContextText {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    fail('CONTEXT_DISCOVERY_LIMIT_INVALID', 'maxBytes must be a positive safe integer.');
  const encoded = utf8.encode(text);
  if (encoded.length <= maxBytes)
    return { text, bytes: encoded.length, encodedBytes: encoded.length, truncated: false };

  let cut = maxBytes;
  let decoded: string | undefined;
  while (cut > 0) {
    try {
      decoded = strictDecoder.decode(encoded.subarray(0, cut));
      break;
    } catch {
      cut -= 1;
    }
  }
  decoded ??= '';
  const retained = utf8.encode(decoded).length;
  const marker = `\n\n[context file truncated: retained ${retained} of ${originalBytes} bytes]`;
  return { text: decoded + marker, bytes: retained, encodedBytes: encoded.length, truncated: true };
}

/** Content identity for a pinned file, including any truncation marker. */
export function contextFileHash(text: string): string {
  return contextHash(text);
}
