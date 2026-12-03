/** Registration metadata, never an authorization or effect receipt. */
export interface PluginToolInvocationMetadata {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly implementationHash: string | null;
  readonly manifestHash: string;
  readonly actionRef: string;
  readonly toolSchemaVersion: string;
  readonly resultSchemaId: string;
  readonly resultVersion: number;
  readonly effectClass: 'read' | 'write' | 'unknown';
}
