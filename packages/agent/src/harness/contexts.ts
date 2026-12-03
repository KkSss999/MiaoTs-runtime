import { contextHash } from '../context/fingerprint';
import type { ContextContribution, ContextSource } from '../contracts/context';

export interface HarnessContextReadRequest {
  signal?: AbortSignal;
  source: Readonly<ContextSource>;
}
export interface HarnessContextValue {
  text?: string;
  contributions?: readonly ContextContribution[];
  /** A remote response may repeat its declared identity; changing it is rejected. */
  source?: ContextSource;
}
type ContextValue = string | HarnessContextValue | undefined;
export interface HarnessContextProvider<Input> {
  id: string;
  /** Adapter version retained by existing schemaVersion 1 Harness snapshots. */
  version: number;
  description: string;
  source?: ContextSource;
  order?: number;
  location?: 'local' | 'remote';
  read(input: Input, request: HarnessContextReadRequest): ContextValue | Promise<ContextValue>;
}
export interface HarnessContextSection {
  id: string;
  version: number;
  revision: string;
  text: string;
  source: ContextSource;
  contributions: readonly ContextContribution[];
}
export interface HarnessContextReadResult {
  sections: HarnessContextSection[];
  revision: string;
  text: string;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('HARNESS_CONTEXT_CANCELLED');
}
function sourceOf<Input>(provider: HarnessContextProvider<Input>): ContextSource {
  return provider.source ?? { id: provider.id, version: provider.version, trust: 'untrusted' };
}
function validateSource(source: ContextSource): void {
  if (
    !source.id.trim() ||
    !['framework', 'host', 'plugin', 'user', 'untrusted'].includes(source.trust) ||
    !(typeof source.version === 'string'
      ? !!source.version.trim()
      : typeof source.version === 'number' && Number.isFinite(source.version)) ||
    (source.uri !== undefined && (!source.uri.trim() || source.uri.includes('\0'))) ||
    (source.contentHash !== undefined && !/^[a-f0-9]{64}$/.test(source.contentHash))
  )
    throw new Error('HARNESS_CONTEXT_SOURCE_INVALID');
}
function sourceIdentity(source: ContextSource) {
  return {
    id: source.id,
    version: source.version,
    trust: source.trust,
    ...(source.uri !== undefined ? { uri: source.uri } : {}),
  };
}
function section<Input>(
  provider: HarnessContextProvider<Input>,
  value: ContextValue,
): HarnessContextSection {
  const declared = sourceOf(provider);
  const result = typeof value === 'string' ? { text: value } : (value ?? {});
  if (
    (result.text !== undefined && typeof result.text !== 'string') ||
    (result.contributions !== undefined && !Array.isArray(result.contributions))
  )
    throw new Error('HARNESS_CONTEXT_VALUE_INVALID: ' + provider.id);
  if (result.source) {
    validateSource(result.source);
    if (contextHash(sourceIdentity(result.source)) !== contextHash(sourceIdentity(declared)))
      throw new Error('HARNESS_CONTEXT_SOURCE_CHANGED: ' + provider.id);
  }
  let contributions: readonly ContextContribution[];
  try {
    contributions = structuredClone(
      result.contributions ??
        (result.text ? [{ id: provider.id, kind: 'instruction', text: result.text }] : []),
    );
  } catch {
    throw new Error('HARNESS_CONTEXT_CONTRIBUTION_INVALID: ' + provider.id);
  }
  for (const contribution of contributions) {
    if (
      !contribution ||
      typeof contribution.id !== 'string' ||
      !contribution.id.trim() ||
      (contribution.kind === 'instruction'
        ? typeof contribution.text !== 'string'
        : contribution.kind === 'messages'
          ? !Array.isArray(contribution.messages)
          : contribution.kind === 'tools'
            ? !Array.isArray(contribution.tools)
            : true)
    )
      throw new Error('HARNESS_CONTEXT_CONTRIBUTION_INVALID: ' + provider.id);
  }
  if (new Set(contributions.map((contribution) => contribution.id)).size !== contributions.length)
    throw new Error('HARNESS_DUPLICATE_CONTEXT_CONTRIBUTION: ' + provider.id);
  const text =
    result.text ??
    contributions
      .flatMap((contribution) => (contribution.kind === 'instruction' ? [contribution.text] : []))
      .join('\n\n');
  const contentHash = contextHash({ text, contributions });
  if (
    (declared.contentHash && declared.contentHash !== contentHash) ||
    (result.source?.contentHash && result.source.contentHash !== contentHash)
  )
    throw new Error('HARNESS_CONTEXT_CONTENT_CHANGED: ' + provider.id);
  const source = { ...declared, contentHash };
  return {
    id: provider.id,
    version: provider.version,
    text,
    source,
    contributions,
    revision: contextHash({
      id: provider.id,
      version: provider.version,
      source,
      text,
      contributions,
    }),
  };
}
function combined(sections: HarnessContextSection[]): HarnessContextReadResult {
  return {
    sections,
    revision: contextHash(sections),
    text: sections
      .map((value) => value.text)
      .filter(Boolean)
      .join('\n\n'),
  };
}

/** One registry for local facts, asynchronous providers and cancellable remote reads. */
export class HarnessContextRegistry<Input> {
  private readonly providers = new Map<string, HarnessContextProvider<Input>>();

  register(provider: HarnessContextProvider<Input>): () => void {
    if (this.providers.has(provider.id))
      throw new Error('HARNESS_DUPLICATE_CONTEXT: ' + provider.id);
    if (
      !provider.id.trim() ||
      !Number.isInteger(provider.version) ||
      provider.version < 1 ||
      (provider.order !== undefined && !Number.isFinite(provider.order)) ||
      typeof provider.read !== 'function'
    )
      throw new Error('HARNESS_CONTEXT_VERSION_INVALID');
    const source = structuredClone(sourceOf(provider));
    validateSource(source);
    if (provider.location === 'remote' && !source.uri)
      throw new Error('HARNESS_CONTEXT_REMOTE_URI_REQUIRED');
    const stored = Object.freeze({ ...provider, source: Object.freeze(source) });
    this.providers.set(provider.id, stored);
    return () => {
      if (this.providers.get(provider.id) === stored) this.providers.delete(provider.id);
    };
  }
  private ordered(): HarnessContextProvider<Input>[] {
    return [...this.providers.values()].sort(
      (left, right) => (left.order ?? 0) - (right.order ?? 0) || left.id.localeCompare(right.id),
    );
  }
  get revision(): string {
    return contextHash(this.list());
  }
  versions(): Record<string, number> {
    return Object.fromEntries(this.ordered().map((provider) => [provider.id, provider.version]));
  }
  sourceVersions(): Record<string, ContextSource['version']> {
    return Object.fromEntries(
      this.ordered().map((provider) => [provider.id, sourceOf(provider).version]),
    );
  }
  list() {
    return this.ordered().map((provider) => ({
      id: provider.id,
      version: provider.version,
      description: provider.description,
      order: provider.order ?? 0,
      location: provider.location ?? 'local',
      source: structuredClone(sourceOf(provider)),
    }));
  }
  private selected(ids: readonly string[], versions: Readonly<Record<string, number>>) {
    if (new Set(ids).size !== ids.length) throw new Error('HARNESS_DUPLICATE_CONTEXT_REFERENCE');
    return ids.map((id) => {
      const provider = this.providers.get(id);
      if (!provider || versions[id] !== provider.version)
        throw new Error('HARNESS_CONTEXT_UNAVAILABLE: ' + id);
      return provider;
    });
  }
  /** Compatibility for callers whose declared providers are entirely synchronous. */
  read(
    ids: readonly string[],
    versions: Readonly<Record<string, number>>,
    input: Input,
  ): HarnessContextReadResult {
    const providers = this.selected(ids, versions);
    const sections = providers.map((provider) => {
      if (provider.location === 'remote')
        throw new Error('HARNESS_CONTEXT_ASYNC_REQUIRED: ' + provider.id);
      const value = provider.read(input, { source: structuredClone(sourceOf(provider)) });
      if (value && typeof (value as Promise<ContextValue>).then === 'function') {
        void Promise.resolve(value).catch(() => undefined);
        throw new Error('HARNESS_CONTEXT_ASYNC_REQUIRED: ' + provider.id);
      }
      if (this.providers.get(provider.id) !== provider)
        throw new Error('HARNESS_CONTEXT_CHANGED: ' + provider.id);
      return section(provider, value as ContextValue);
    });
    for (const provider of providers)
      if (this.providers.get(provider.id) !== provider)
        throw new Error('HARNESS_CONTEXT_CHANGED: ' + provider.id);
    return combined(sections);
  }
  async readAsync(
    ids: readonly string[],
    versions: Readonly<Record<string, number>>,
    input: Input,
    options: { signal?: AbortSignal } = {},
  ): Promise<HarnessContextReadResult> {
    throwIfAborted(options.signal);
    const providers = this.selected(ids, versions);
    const sections: HarnessContextSection[] = [];
    for (const provider of providers) {
      throwIfAborted(options.signal);
      const pending = Promise.resolve().then(() => {
        throwIfAborted(options.signal);
        return provider.read(input, {
          signal: options.signal,
          source: structuredClone(sourceOf(provider)),
        });
      });
      let removeAbort = () => {};
      try {
        const value = options.signal
          ? await Promise.race([
              pending,
              new Promise<never>((_resolve, reject) => {
                const signal = options.signal!;
                const abort = () => reject(signal.reason ?? new Error('HARNESS_CONTEXT_CANCELLED'));
                signal.addEventListener('abort', abort, { once: true });
                removeAbort = () => signal.removeEventListener('abort', abort);
                if (signal.aborted) abort();
              }),
            ])
          : await pending;
        throwIfAborted(options.signal);
        if (this.providers.get(provider.id) !== provider)
          throw new Error('HARNESS_CONTEXT_CHANGED: ' + provider.id);
        sections.push(section(provider, value));
      } finally {
        removeAbort();
      }
    }
    throwIfAborted(options.signal);
    for (const provider of providers)
      if (this.providers.get(provider.id) !== provider)
        throw new Error('HARNESS_CONTEXT_CHANGED: ' + provider.id);
    return combined(sections);
  }
}
