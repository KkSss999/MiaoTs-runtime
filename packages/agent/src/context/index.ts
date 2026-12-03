export {
  ContextService,
  ContextPreparationError,
  readContextServiceSnapshot,
} from './context-service';
export type {
  ContextServiceOptions,
  PrepareContextInput,
  PreparedContext,
  ContextServiceSnapshot,
  ContextRequestBudget,
  ContextToolResultInput,
  SourcedContextContribution,
  PreparedContextSource,
} from './context-service';
export { ContextManager, findCompactionCutIndex } from './context-manager';
export type { ContextManagerOptions, ContextTransformInfo, Summarizer } from './context-manager';
export { HarnessContextRegistry } from '../harness/contexts';
export type {
  HarnessContextProvider,
  HarnessContextReadRequest,
  HarnessContextReadResult,
  HarnessContextSection,
  HarnessContextValue,
} from '../harness/contexts';
export { readProjection, transcriptHash } from './projection';
export type { ContextProjection } from './projection';
export { RequestPressureMeter } from './request-pressure';
export { createOpenAIResponsesTokenCounter } from './openai-responses-token-counter';
export { contextHash, toolsFingerprint } from './fingerprint';
export type { ContextResultStore } from './spill';
export { createContextResultReader } from './result-reader';
export { effectReceiptText } from './receipt-text';
export {
  ContextDiscoveryError,
  DEFAULT_CONTEXT_FILE_MAX_BYTES,
  CONTEXT_FILE_PROVIDER_ORDER_BASE,
  validateContextDiscoveryOptions,
  truncateUtf8,
  contextFileHash,
} from './discovery';
export type {
  ContextDiscoveryCode,
  ContextDiscoveryOptions,
  ContextSourceDefinition,
  ContextSourceRoot,
  ContextSourceTrustInput,
  ResolvedContextDiscovery,
  ResolvedContextSource,
  TruncatedContextText,
} from './discovery';
export {
  isWithin,
  isSafeRelativePath,
  isSafeRelativeRootPath,
  normalizeRelativePath,
} from './path-scope';

export type { CompactionRouteSnapshot } from './settings';
