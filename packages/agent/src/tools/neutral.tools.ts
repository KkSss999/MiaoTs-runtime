import type { NativeToolName } from '../contracts/file-exec';

/** Optional application resource metadata. Primitive execution belongs to WorkspaceFileExecService. */
export interface NeutralResourceProvider {
  parameters(access: 'read' | 'write'): readonly Record<string, unknown>[];
  descriptions?: Partial<Record<NativeToolName, string>>;
  result?(
    tool: NativeToolName,
    parameters: Record<string, unknown>,
    result: unknown,
    operationId: string,
  ): void;
}
