/** Public framework surface. Mutable runtime, task stores and product adapters are internal. */
export * from './contracts';
export type { AgentSessionStore, AgentInputJournalTransfer } from './sessions/session-store';
export type { AgentPersistence } from './storage/agent-persistence';
export { openAgentDatabase } from './storage/open-agent-database';
export type {
  AgentDatabaseBackupInfo,
  OpenAgentDatabaseOptions,
  OpenedAgentDatabase,
} from './storage/open-agent-database';
export { createAgentApplication } from './server/agent-application';
export type { AgentApplication, AgentApplicationOptions } from './server/agent-application';
export {
  AgentServiceClient,
  AgentServiceClientError,
  createAgentChannelTransport,
  createNodeAgentServiceChannel,
} from './client';
export type {
  AgentServiceClientOptions,
  AgentServiceCallOptions,
  AgentServiceEventOptions,
  AgentServiceMessageChannel,
  AgentChannelTransport,
} from './client';
export { PluginRuntime } from './plugins';
export type { PluginRuntimeOptions } from './plugins';
export { createExtension } from './plugins';
export type {
  CompiledExtension,
  ExtensionAPI,
  ExtensionContextDefinition,
  ExtensionEventOptions,
  ExtensionEventOf,
  ExtensionEventHandler,
  ExtensionOptions,
  ExtensionToolDefinition,
} from './plugins';
export { ToolRegistry } from './tools/tool-registry';
export {
  ContextService,
  ContextPreparationError,
  HarnessContextRegistry,
  createContextResultReader,
} from './context';
export type {
  ContextServiceOptions,
  PrepareContextInput,
  PreparedContext,
  ContextServiceSnapshot,
  ContextRequestBudget,
  ContextToolResultInput,
  SourcedContextContribution,
  ContextResultStore,
  ContextDiscoveryOptions,
  ContextSourceDefinition,
  ContextSourceRoot,
  ContextSourceTrustInput,
} from './context';
export {
  WorkspaceFileExecService,
  NativeFileExecDriver,
  WorkspaceFileExecError,
  WorkspaceFileExecModule,
  createWorkspaceFileExecModule,
  createWorkspaceFileExecAuthorizationProvider,
} from './file-exec';
export type {
  WorkspaceFileExecServiceOptions,
  WorkspaceFileExecDriver,
  WorkspaceFileExecModuleOptions,
} from './file-exec';
export {
  createNativeTools,
  nativeToolFailureResult,
  NativeToolExecutionError,
} from './native-tools';
export type { NativeToolsOptions } from './native-tools';
export type {
  AgentTool,
  AgentToolResult,
  ToolResultAuthority,
  ToolResultAuthorityContext,
} from './core';
export type {
  MiaoSkill,
  SkillProvider,
  SkillProviderContext,
  SkillProviderDiscovery,
  SkillProviderIssue,
  SkillSummary,
} from './foundation/skills';
export { EnvAuthProvider, StaticAuthProvider, PROVIDER_API_KEY_ENV } from './model/auth-provider';
export type { AgentAuthProvider } from './model/auth-provider';
export { ModelRegistry } from './model/model-registry';
export { ProviderRegistry } from './model/provider-registry';
export type { ProviderFactory } from './model/provider-registry';
export type { EffectiveModelConfig } from './foundation/contracts/models/types';
export type {
  AgentProviderConfig,
  ProviderApiFormat,
} from './foundation/contracts/models/providers';
export {
  buildCatalogModel,
  mergeProviderCatalog,
  reasoningOffSamplingParams,
} from './model/provider-catalog';
export * as nativeModel from './model/native/values';
