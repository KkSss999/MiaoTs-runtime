// Framework dependency slice; preserves legacy persisted shapes during adoption.
export { ExecutionJsonSchema, parseExecutionWire, type ExecutionJson } from './values';

export { ExecutionAtomicReceiptSchema, type ExecutionPendingOperation } from './tools';

export {
  ExecutionSpecSchema,
  assertExecutionResumeCompatible,
  type ExecutionSpec,
  type ExecutorCheckpoint,
  type ExecutorEvent,
} from './protocol';

export {
  type ExecutorEventSink,
  type ExecutorHandle,
  type HarnessExecutionContext,
  type ExecutorPort,
} from './ports';

export {
  EXECUTION_SPEC_FORMAT,
  EXECUTION_CHECKPOINT_FORMAT,
  EXECUTOR_EVENT_FORMAT,
  ExecutorCheckpointSchema,
  ExecutorEventSchema,
} from './protocol';
export { PREPARED_EXECUTION_CONTEXT_FORMAT } from './context';
