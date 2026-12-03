// Framework dependency slice; preserves legacy persisted shapes during adoption.
export { type SqliteDatabase } from './sqlite';

export {
  VersionUseSchema,
  type VersionUse,
  VersionUseOwnerSchema,
  type VersionUseKey,
  type VersionUseOwner,
  type VersionUseLedger,
} from './changes';

export {
  type StorageMigrationSpec,
  type StorageMigrationOptions,
  type StorageMigrationReport,
  validateMigrationSpec,
  StorageMigrationError,
  type StorageBackupPort,
} from './storage-migration';

export { type FileAccessMode, type MiaoSettings } from './settings';

export { type AgentRunId, type AgentSessionId } from './agent/ids';

export {
  type MiaoModelConfig,
  type MiaoModelInfo,
  type MiaoProviderInfo,
  type MiaoThinkingLevel,
} from './agent/model';

export { type ModelCallRecord, type ModelCallPurpose } from './agent/model-call';

export { type AgentImage } from './agent/image';

export {
  type MiaoAgentState,
  type MiaoAgentStatus,
  type MiaoConversationMessage,
  type MiaoAgentEntity,
  type MiaoAgentSession,
  type MiaoSkillInfo,
  type MiaoConversationPage,
  type MiaoCompactionMarker,
  type MiaoRestoredSession,
  type MiaoAgentEntityStatus,
  type MiaoContextState,
} from './agent/state';

export {
  MiaoRunProgressSchema,
  type MiaoRunEvidenceRef,
  type MiaoRunReport,
  type MiaoRunStatus,
} from './agent/run';

export {
  AgentReportContentSchema,
  renderAgentReportMarkdown,
  type AgentReportContent,
} from './agent/report-content';

export {
  type HarnessTask,
  type HarnessOwnerRequest,
  type HarnessBinding,
  type HarnessExecution,
  type HarnessFailure,
  type HarnessDelivery,
  HarnessRecordSchema,
  type HarnessRecord,
  type HarnessRecordKind,
} from './agent/harness';

export {
  describeMiaoTool,
  describeMiaoToolDetail,
  type MiaoWorkflowRun,
  type MiaoWorkflowStep,
} from './agent/workflow';

export {
  AGENT_INPUT_LIMITS,
  type AgentQueuedInput,
  type AgentMessageSource,
  type AgentMessageSender,
  AgentMessageSenderSchema,
  type AgentHostSender,
  AgentHostSenderSchema,
  type AgentInputSender,
  type AgentOwnerAnswer,
  type AgentInputContinuation,
  isAgentMessageSender,
  type AgentSendReceipt,
  type AgentSendInput,
  AgentSendSchema,
  type AgentInputState,
  type AgentQueuePause,
} from './agent/input-queue';

export {
  emptySessionUsage,
  emptyUsage,
  type MiaoSessionUsage,
  type MiaoUsage,
  type MiaoCostUsage,
  addUsage,
  contextTokensOf,
} from './agent/usage';

export {
  classifyAgentError,
  safeAgentError,
  terminalTurnErrorCode,
  type MiaoAgentError,
  type AgentErrorCode,
  isAgentErrorCode,
} from './agent/errors';

export { type MiaoAgentEvent } from './agent/events';

export {
  ASK_USER_TOOL,
  askFromArgs,
  parseMiaoNotice,
  AnswerAskSchema,
  miaoNotice,
  type MiaoPendingAsk,
  ASK_MAX_OPTIONS,
} from './agent/ask';

export { type AgentRuntimeHealth } from './agent/protocol';

export {
  officialToolContract,
  resolveToolContract,
  type OfficialToolContract,
  toolAuditEffect,
  toolUnavailableReason,
  checkOfficialToolDependency,
} from './official-tools';

export {
  type TextTokenCounter,
  type EffectiveModelConfig,
  type AgentProviderConfig,
  type ProviderApiFormat,
  observationBudgetChars,
} from './models/index';

export {
  InlineResultPublishSchema,
  type InlineResultDocument,
  type InlineResultPublish,
  type InlineResultRef,
  type InlineResultContent,
} from './agent/inline-result';

export {
  InlineHtmlPublishSchema,
  type InlineHtmlDocument,
  type InlineHtmlPublish,
  INLINE_HTML_MAX_CHARS,
} from './agent/inline-html';

export {
  type AtomicHostReceipt,
  atomicResultContract,
  inspectAtomicError,
  inspectAtomicResult,
  atomicReferences,
  type AtomicStatus,
} from './atomic-results';

export { isResourceAddressError, parseResourceAddress } from './resource-address';

export { TEMP_RESULT_LIMITS } from './result-resource';

export { FileReadOperationSchema, FileWriteOperationSchema } from './file-operations';

export {
  operationResultStatus,
  presentToolCall,
  operationResultDetail,
  resultStatusMessage,
  failedOperationStatus,
} from './agent/operation-presentation';
