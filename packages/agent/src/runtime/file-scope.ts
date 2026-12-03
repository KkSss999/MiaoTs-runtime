import type { ExecutionEnv } from '../core';
import type { FileAccessMode, MiaoSettings } from '../foundation/contracts/index';

/**
 * What this Session may do with workspace files, and what it must be told about that.
 *
 * Three answers are entangled and have to agree: whether a file environment exists at all, whether
 * the Session may read or also write, and which limitations the prompt states. They used to live
 * as four private methods on `AgentRuntime` with nine call sites, which made it easy to change one
 * and forget another — a session could be offered a writer while its access was withheld,
 * or be told it cannot see a file it could read.
 *
 * Everything comes in through `FileScopePort`. No Session state is held here: the answer is a
 * function of the settings being applied and the file provider, which is exactly why it can be
 * asked before a Session exists.
 */

export interface FileScopePort {
  /** The settings currently applied by Main; never read from disk here. */
  settings(): MiaoSettings | undefined;
  /** The workspace file provider, absent when the runtime was built without one. */
  files():
    | {
        access?: FileAccessMode;
        createEnv(
          scopeRoot: string,
          workspaceId?: string,
          authorized?: (write: boolean) => boolean,
        ): ExecutionEnv | undefined;
      }
    | undefined;
}

export class FileScope {
  constructor(private readonly port: FileScopePort) {}

  /**
   * Whether this Session may read files, write them, or neither.
   *
   * Takes the settings it is asked about rather than always reading the applied ones, so a
   * settings change is judged against the settings being applied and not the previous ones.
   */
  accessMode(settings: MiaoSettings | undefined = this.port.settings()): FileAccessMode {
    return settings?.fileAccess ?? this.port.files()?.access ?? 'read-write';
  }

  /**
   * The workspace file environment for these settings, if one can be built.
   *
   * The environment is handed a *permission check*, not a snapshot: a write that starts after
   * file access was turned off, or after the scope root changed, must fail even though the tool
   * was offered while it was still allowed.
   */
  env(workspaceId?: string): ExecutionEnv | undefined {
    const root = this.port.settings()?.scopeRoot;
    const files = this.port.files();
    if (!root || !files) return undefined;
    return files.createEnv(
      root,
      workspaceId,
      (write) =>
        this.port.settings()?.scopeRoot === root &&
        this.accessMode() !== 'off' &&
        (!write || this.accessMode() === 'read-write'),
    );
  }

  /**
   * What this Session cannot do, and why — stated, never inferred.
   *
   * Each note is keyed off the current file access setting and provider availability.
   *
   * The notes that *do* appear are the ones worth the words: a tool a model would reasonably
   * expect and cannot have. Everything else is covered by the inventory, which lists what is there
   * and says the list is complete.
   */
  limitations(toolNames: readonly string[], canSeeImages: boolean, workspaceId?: string): string[] {
    const notes: string[] = [];

    void toolNames;
    void canSeeImages;

    const access = this.accessMode();
    const files = this.port.files();
    if (files && access !== 'off' && !this.env(workspaceId)) {
      notes.push(
        'The workspace file context is not ready. Report this limitation rather than guessing paths or claiming the files are empty.',
      );
    }
    if (files && access === 'read') {
      notes.push(
        'file_write is not available: file access is read-only for this ' +
          'session. Read what you need and, when something has to be written, say so rather ' +
          'than promising to write it.',
      );
    } else if (files && access === 'off') {
      notes.push(
        'Workspace file access is off for this session, so file:/// resources cannot be ' +
          'read or written. file_read may still access explicitly authorized service resources. Anything you produce has to be said in the ' +
          'conversation.',
      );
    }

    return notes;
  }

  /**
   * Bring the registered file tools in line with the settings.
   *
   * Nothing to do: the retired global `file_*` tools are gone and the merged file entry is
   * registered per Session/Workspace. This stays as the single place that answers "what has to
   * change when file settings change", so that answer is not scattered.
   */
  reconcile(): void {}
}
