/**
 * Legacy product values that still appear in persisted records and execution wire values.
 *
 * They are input only: read them, normalize them, and write Miao names for every new record.
 * Keeping them in one table means no other framework file has to know a consumer's name, and the
 * compatibility surface stays countable. `test/architecture-boundaries.test.ts` enforces that.
 */

/** AAD namespace used by encrypted columns written before the Miao namespace. */
export const LEGACY_AAD_NAMESPACE = 'vendlinc:';

export const LEGACY_HOST_ENVIRONMENT_LEASE_FORMAT = 'vendlinc.environment-lease/1';
export const LEGACY_PREPARED_EXECUTION_CONTEXT_FORMAT = 'vendlinc.execution-context/1';
export const LEGACY_EXECUTION_SPEC_FORMAT = 'vendlinc.execution/1';
export const LEGACY_EXECUTION_CHECKPOINT_FORMAT = 'vendlinc.execution-checkpoint/1';
export const LEGACY_EXECUTOR_EVENT_FORMAT = 'vendlinc.executor-event/1';

/** Transcript tags on an input queued before the Miao tag names. */
export const LEGACY_INPUT_TAGS = {
  id: 'vendlincInputId',
  delivery: 'vendlincInputDelivery',
  source: 'vendlincInputSource',
  sender: 'vendlincInputSender',
} as const;
