// Framework dependency slice; preserves legacy persisted shapes during adoption.
export {
  decodeCanonicalCompletion,
  decodeCanonicalStreamChunk,
  encodeCanonicalModelInput,
  type CanonicalModelCompletion,
  type CanonicalStreamChunk,
  encodeCanonicalRequestBody,
  canonicalRequestBody,
  type CanonicalModelRequestBody,
  type ModelContentPart,
  type ModelMessage,
  type ModelSettings,
  type ModelToolDescriptor,
} from './canonical';

export { hashOf } from './hash';

export { fromEffectiveModelConfig, type ModelConfiguration } from './configuration';

export { parseModelConfigurationId, type ModelTransportRequest } from './transport';

export { createFetchModelTransport } from './fetch-transport';

export { receiptFetch, observeModelFetch } from './observe';

export { DEFAULT_MODEL_RETRY, resolveRetryPolicy, type ModelRetryPolicy } from './retry';

export { normalizeUsage, accrueUsage, isCountableUsage } from './usage';

export {
  ModelCallJournal,
  type ModelCallEntry,
  type ModelCallScope,
  type ModelCallStore,
} from './journal';

export {
  type ModelStreamRequest,
  type ModelStreamOptions,
  type ModelStreamResult,
  type ModelSystemOptions,
  type NativeModelPort,
  ModelSystem,
} from './model-system';

export {
  createChatClient,
  type ChatClient,
  type ChatMessage,
  type ChatDelta,
  type ChatUsage,
  type ChatStreamResult,
  type ChatStreamOptions,
} from './chat';

export { resolveModelTextTokenizer, type ModelTokenizerResolver } from './text-tokenizer';
