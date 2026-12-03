// Framework dependency slice; preserves legacy persisted shapes during adoption.
/**
 * Temporary tool-result resources. Bytes are measured on the actual UTF-8/binary content, the TTL
 * applies to creation only, and archived deliverables or Event intents are never counted here.
 */
export const TEMP_RESULT_LIMITS = Object.freeze({
  maxBytesPerResult: 16 * 1024 * 1024,
  maxBytesPerSession: 64 * 1024 * 1024,
  maxBytesPerWorkspace: 256 * 1024 * 1024,
  ttlMs: 14 * 24 * 60 * 60 * 1000,
  defaultPageBytes: 6_000,
  maxPageBytes: 24_000,
});
