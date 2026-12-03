import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createJiti } from 'jiti';
import type { CompiledExtension } from './extension-api';

interface LoadedModule<T> {
  exports: T;
  implementationHash: string;
}

/**
 * Optional loader for trusted, in-process Node/TypeScript modules.
 * Evaluates module top-level code but never invokes exported factories or lifecycle hooks.
 * This is not an isolation boundary; extensions have the host process's permissions.
 */
export class NodePluginLoader {
  private readonly modules = new Map<string, LoadedModule<unknown>>();
  private readonly invalidated = new Set<string>();
  private readonly pending = new Map<string, Promise<LoadedModule<unknown>>>();

  load<TModule = unknown>(path: string): Promise<TModule> {
    return this.loadRecord(resolve(path)).then((record) => record.exports as TModule);
  }

  /** Loads a compiled extension and pins the exact source bytes of its entry module. */
  async loadExtension<
    TModule extends { default: CompiledExtension } = { default: CompiledExtension },
  >(path: string): Promise<TModule> {
    return this.withImplementationHash(await this.loadRecord(resolve(path))) as TModule;
  }

  /** Retains the last successful export until the next load succeeds. */
  invalidate(path: string): void {
    this.invalidated.add(resolve(path));
  }

  /** Serializes replacement after any in-flight evaluation of the same file. */
  async reload<TModule = unknown>(path: string): Promise<TModule> {
    return this.reloadRecord(resolve(path)).then((record) => record.exports as TModule);
  }

  /** Re-evaluates a compiled extension and binds its source digest to its manifest. */
  async reloadExtension<
    TModule extends { default: CompiledExtension } = { default: CompiledExtension },
  >(path: string): Promise<TModule> {
    return this.withImplementationHash(await this.reloadRecord(resolve(path))) as TModule;
  }

  private async reloadRecord(filename: string): Promise<LoadedModule<unknown>> {
    const previous = this.pending.get(filename);
    if (previous) {
      await previous.catch(() => undefined);
      return this.reloadRecord(filename);
    }
    return this.evaluate(filename);
  }

  private loadRecord(filename: string): Promise<LoadedModule<unknown>> {
    const pending = this.pending.get(filename);
    if (pending) return pending;
    const existing = this.modules.get(filename);
    if (existing && !this.invalidated.has(filename)) return Promise.resolve(existing);
    return this.evaluate(filename);
  }

  private withImplementationHash<TModule>(record: LoadedModule<TModule>): TModule {
    const module = record.exports as { default?: CompiledExtension };
    const extension = module?.default;
    if (!extension || !extension.manifest || !extension.bindings)
      throw new Error('PLUGIN_MODULE_EXPORT_INVALID');
    return {
      ...module,
      default: {
        ...extension,
        manifest: { ...extension.manifest, implementationHash: record.implementationHash },
      },
    } as TModule;
  }

  private async evaluate(filename: string): Promise<LoadedModule<unknown>> {
    // Do not share Node's require cache or persistent transform cache. This also
    // reloads local imported helpers without mutating another loader's cache.
    const jiti = createJiti(import.meta.url, {
      moduleCache: false,
      fsCache: false,
      tryNative: false,
      interopDefault: false,
    });
    this.invalidated.delete(filename);
    const pending = (async () => {
      const source = await readFile(filename);
      const exports = await jiti.import<unknown>(filename);
      const currentSource = await readFile(filename);
      const implementationHash = createHash('sha256').update(source).digest('hex');
      if (!source.equals(currentSource)) throw new Error('PLUGIN_SOURCE_CHANGED_DURING_LOAD');
      const record = { exports, implementationHash };
      this.modules.set(filename, record);
      return record;
    })();
    this.pending.set(filename, pending);
    void pending
      .finally(() => {
        if (this.pending.get(filename) === pending) this.pending.delete(filename);
      })
      .catch(() => undefined);
    return pending;
  }
}
