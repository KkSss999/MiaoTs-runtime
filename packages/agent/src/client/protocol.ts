import {
  AGENT_SERVICE_PROTOCOL,
  isImageReferenceMimeType,
  type AgentServiceCommandName,
  type AgentServiceEvent,
  type AgentServiceQueryName,
  type AgentServiceRequest,
  type AgentServiceResponse,
} from '../contracts/agent-service';
import type { ProcessGeneration } from '../contracts/identity';
import {
  AgentHostSenderSchema,
  AgentMessageSenderSchema,
} from '../foundation/contracts/agent/input-queue';

export class AgentServiceProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AgentServiceProtocolError';
  }
}
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const revision = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
function validInputOrigin(source: unknown, sender: unknown): boolean {
  if (source === undefined && sender === undefined) return true; // Older service snapshots.
  if (source === null) return sender === null || sender === undefined;
  if (source === 'owner') return sender === null || sender === undefined;
  if (source === 'host')
    return (
      sender === null || sender === undefined || AgentHostSenderSchema.safeParse(sender).success
    );
  if (source === 'agent')
    return sender === undefined || AgentMessageSenderSchema.safeParse(sender).success;
  return false;
}
export const isServiceGeneration = (value: unknown): value is ProcessGeneration =>
  text(value) || (typeof value === 'number' && Number.isFinite(value));
function invalid(message = 'The Agent service message does not match protocol 1.'): never {
  throw new AgentServiceProtocolError('AGENT_SERVICE_PROTOCOL_INVALID', message);
}
export function serviceWireCopy<T>(value: T): T {
  try {
    const encoded = JSON.stringify(value, (_key, item: unknown) => {
      if (
        typeof item === 'function' ||
        typeof item === 'symbol' ||
        typeof item === 'bigint' ||
        (typeof item === 'number' && !Number.isFinite(item))
      )
        invalid();
      return item;
    });
    if (encoded === undefined) invalid();
    return JSON.parse(encoded) as T;
  } catch (error) {
    if (error instanceof AgentServiceProtocolError) throw error;
    return invalid();
  }
}
export function freezeServiceSnapshot<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freezeServiceSnapshot(item);
    Object.freeze(value);
  }
  return value;
}
export function serviceRequestFingerprint(value: AgentServiceRequest): string {
  const canonical = (item: unknown): string =>
    item === null || typeof item !== 'object'
      ? JSON.stringify(item)
      : Array.isArray(item)
        ? '[' + item.map(canonical).join(',') + ']'
        : '{' +
          Object.keys(item)
            .sort()
            .map(
              (key) =>
                JSON.stringify(key) + ':' + canonical((item as Record<string, unknown>)[key]),
            )
            .join(',') +
          '}';
  return canonical(serviceWireCopy(value));
}
const commandKeys: Record<AgentServiceCommandName, readonly string[]> = {
  'service.start': [],
  'service.close': ['mode', 'reason'],
  'identity.create': ['workspaceId', 'parentAgentId', 'name'],
  'identity.set-status': ['workspaceId', 'agentId', 'expectedRevision', 'status'],
  'identity.rename': ['workspaceId', 'agentId', 'expectedRevision', 'name'],
  'identity.bind': ['workspaceId', 'agentId', 'expectedRevision', 'bindingId'],
  'session.create': ['workspaceId', 'agentId', 'title', 'model'],
  'session.model.select': ['target', 'expectedRevision', 'model'],
  'input.send': [
    'target',
    'text',
    'images',
    'mode',
    'continuation',
    'requireExactSession',
    'requireExactTarget',
  ],
  'input.transfer': [
    'source',
    'target',
    'expectedSourceRevision',
    'expectedTargetRevision',
    'stopActive',
    'migrationId',
    'releaseSessionBindings',
  ],
  'input.cancel': ['target', 'inputId', 'expectedRevision'],
  'input.defer': ['target', 'inputId', 'expectedRevision'],
  'input.promote': ['target', 'inputId', 'expectedRevision'],
  'context.compact': ['target', 'instructions'],
  'input.pause': ['target', 'expectedRevision', 'migrationId'],
  'input.resume': ['target', 'expectedRevision', 'migrationId'],
  'child.create': ['parent', 'parentTaskId', 'expectedParentRevision', 'task', 'name'],
  'child.send': ['target', 'text', 'mode'],
  'child.reply': ['source', 'text', 'expectReply'],
  'child.stop': ['target', 'taskId', 'executionId', 'expectedTaskRevision', 'reason'],
  'child.unload': ['target', 'reason', 'precondition'],
  'task.stop': ['target', 'reason'],
  'task.resume': ['target'],
  'owner.answer': ['target', 'ownerRequestId', 'expectedRevision', 'answer'],
};
const queryKeys: Record<AgentServiceQueryName, readonly string[]> = {
  'service.status': [],
  'service.ready': [],
  'request.get': ['requestId', 'originalGeneration'],
  'identity.get': ['workspaceId', 'agentId'],
  'identity.list': ['workspaceId', 'cursor', 'limit'],
  'session.get': ['target'],
  'session.list': ['workspaceId', 'agentId', 'cursor', 'limit'],
  'session.transcript': [
    'target',
    'before',
    'from',
    'limit',
    'expectedRevision',
    'includeToolResultContent',
  ],
  'session.image-references': ['target', 'limit'],
  'session.results': ['target'],
  'result.document': ['target', 'id', 'revision'],
  'result.source': ['target', 'id', 'revision', 'sourceId'],
  'context.inspect': ['target', 'taskId', 'executionId', 'preview', 'includeText'],
  'input.get': ['target'],
  'input.task.get': ['target', 'requestId', 'originalGeneration', 'inputId'],
  'skills.refresh': ['target'],
  'child.get': ['parent', 'childId'],
  'child.list': ['parent', 'includeUnloaded'],
  'child.resolve': ['target'],
  'task.get': ['workspaceId', 'taskId'],
  'task.list': ['target', 'cursor', 'limit'],
  'execution.list': ['target'],
  'execution.invocations': ['target', 'cursor', 'limit'],
  'owner.list': ['target'],
  'report.get': ['workspaceId', 'reportId'],
};
export const AGENT_SERVICE_COMMAND_NAMES = Object.freeze(
  Object.keys(commandKeys) as AgentServiceCommandName[],
);
export const AGENT_SERVICE_QUERY_NAMES = Object.freeze(
  Object.keys(queryKeys) as AgentServiceQueryName[],
);
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    invalid('Unknown Agent service field.');
}
function nullableText(value: unknown): boolean {
  return value === null || text(value);
}
function session(value: unknown): value is Record<string, unknown> {
  if (
    !record(value) ||
    !text(value.workspaceId) ||
    !text(value.sessionId) ||
    !nullableText(value.agentId)
  )
    return false;
  keys(value, ['workspaceId', 'agentId', 'sessionId']);
  return true;
}
function task(value: unknown, expected: boolean): boolean {
  if (
    !record(value) ||
    !text(value.workspaceId) ||
    !text(value.sessionId) ||
    !nullableText(value.agentId) ||
    !text(value.taskId) ||
    !nullableText(value.executionId)
  )
    return false;
  keys(value, [
    'workspaceId',
    'agentId',
    'sessionId',
    'taskId',
    'executionId',
    ...(expected ? ['expectedRevision'] : []),
  ]);
  return !expected || revision(value.expectedRevision);
}
function child(value: unknown, expected: boolean): boolean {
  if (
    !record(value) ||
    ![
      'workspaceId',
      'childId',
      'ownerAgentId',
      'sessionId',
      'parentAgentId',
      'parentSessionId',
    ].every((key) => text(value[key])) ||
    !nullableText(value.parentTaskId)
  )
    return false;
  keys(value, [
    'workspaceId',
    'childId',
    'ownerAgentId',
    'sessionId',
    'parentAgentId',
    'parentSessionId',
    'parentTaskId',
    ...(expected ? ['expectedRevision'] : []),
  ]);
  return !expected || revision(value.expectedRevision);
}
function required(value: boolean): void {
  if (!value) invalid('Invalid Agent service payload.');
}
function validatePayload(name: string, payload: Record<string, unknown>): void {
  if (payload.limit !== undefined) required(revision(payload.limit) && Number(payload.limit) > 0);
  if (payload.cursor !== undefined) required(text(payload.cursor));
  switch (name) {
    case 'service.start':
    case 'service.status':
    case 'service.ready':
      return;
    case 'service.close':
      required(['drain', 'cancel'].includes(String(payload.mode)) && text(payload.reason));
      return;
    case 'request.get':
      required(
        text(payload.requestId) &&
          (payload.originalGeneration === null || isServiceGeneration(payload.originalGeneration)),
      );
      return;
    case 'identity.create':
      required(
        text(payload.workspaceId) && nullableText(payload.parentAgentId) && text(payload.name),
      );
      return;
    case 'identity.set-status':
      required(
        text(payload.workspaceId) &&
          text(payload.agentId) &&
          revision(payload.expectedRevision) &&
          ['active', 'paused'].includes(String(payload.status)),
      );
      return;
    case 'identity.rename':
      required(
        text(payload.workspaceId) &&
          text(payload.agentId) &&
          revision(payload.expectedRevision) &&
          text(payload.name) &&
          (payload.name as string).length <= 120 &&
          payload.name === (payload.name as string).trim(),
      );
      return;
    case 'identity.bind':
      required(
        text(payload.workspaceId) &&
          text(payload.agentId) &&
          revision(payload.expectedRevision) &&
          text(payload.bindingId),
      );
      return;
    case 'identity.get':
      required(text(payload.workspaceId) && text(payload.agentId));
      return;
    case 'identity.list':
      required(text(payload.workspaceId));
      return;
    case 'session.create':
      required(
        text(payload.workspaceId) &&
          text(payload.agentId) &&
          (payload.title === undefined || text(payload.title)),
      );
      if (payload.model !== undefined) {
        required(record(payload.model));
        const model = payload.model as Record<string, unknown>;
        keys(model, ['providerId', 'modelId', 'api', 'thinkingLevel', 'maxOutputTokens']);
        required(
          text(model.providerId) &&
            text(model.modelId) &&
            (model.api === undefined || text(model.api)) &&
            (model.thinkingLevel === undefined ||
              ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(
                String(model.thinkingLevel),
              )) &&
            (model.maxOutputTokens === undefined ||
              (revision(model.maxOutputTokens) && Number(model.maxOutputTokens) > 0)),
        );
      }
      return;
    case 'session.model.select': {
      required(
        session(payload.target) && revision(payload.expectedRevision) && record(payload.model),
      );
      const model = payload.model as Record<string, unknown>;
      keys(model, ['providerId', 'modelId', 'api', 'thinkingLevel', 'maxOutputTokens']);
      required(
        text(model.providerId) &&
          text(model.modelId) &&
          (model.api === undefined || text(model.api)) &&
          (model.thinkingLevel === undefined ||
            ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(
              String(model.thinkingLevel),
            )) &&
          (model.maxOutputTokens === undefined ||
            (revision(model.maxOutputTokens) && Number(model.maxOutputTokens) > 0)),
      );
      return;
    }
    case 'session.list':
      required(
        text(payload.workspaceId) && (payload.agentId === undefined || text(payload.agentId)),
      );
      return;
    case 'session.get':
    case 'session.results':
    case 'input.get':
    case 'task.list':
    case 'owner.list':
    case 'skills.refresh':
    case 'child.resolve':
      required(session(payload.target));
      return;
    case 'result.document':
    case 'result.source':
      required(
        session(payload.target) &&
          text(payload.id) &&
          payload.revision === 1 &&
          (name !== 'result.source' || text(payload.sourceId)),
      );
      return;
    case 'input.task.get':
      required(
        session(payload.target) &&
          ((text(payload.requestId) &&
            isServiceGeneration(payload.originalGeneration) &&
            (payload.inputId === undefined || text(payload.inputId))) ||
            (payload.requestId === undefined &&
              payload.originalGeneration === undefined &&
              text(payload.inputId))),
      );
      return;
    case 'session.image-references':
      required(
        session(payload.target) &&
          (payload.limit === undefined || (revision(payload.limit) && Number(payload.limit) > 0)),
      );
      return;
    case 'session.transcript':
      required(
        session(payload.target) &&
          (payload.includeToolResultContent === undefined ||
            typeof payload.includeToolResultContent === 'boolean') &&
          (payload.from === undefined ||
            (revision(payload.from) && payload.before === undefined)) &&
          (payload.before === undefined || revision(payload.before)) &&
          (payload.expectedRevision === undefined || revision(payload.expectedRevision)),
      );
      return;
    case 'context.inspect':
      required(
        session(payload.target) &&
          (payload.taskId === undefined || text(payload.taskId)) &&
          (payload.executionId === undefined || text(payload.executionId)) &&
          (payload.preview === undefined || typeof payload.preview === 'boolean') &&
          (payload.includeText === undefined || typeof payload.includeText === 'boolean'),
      );
      return;
    case 'input.send':
      required(
        session(payload.target) &&
          typeof payload.text === 'string' &&
          (payload.text.trim().length > 0 ||
            (Array.isArray(payload.images) && payload.images.length > 0)) &&
          ['queue', 'steer', 'interrupt'].includes(String(payload.mode)),
      );
      if (payload.images !== undefined)
        required(
          Array.isArray(payload.images) &&
            payload.images.every(
              (image) =>
                record(image) &&
                Object.keys(image).every((key) => key === 'data' || key === 'mimeType') &&
                text(image.data) &&
                text(image.mimeType),
            ),
        );
      if (payload.continuation !== undefined) {
        required(record(payload.continuation));
        const continuation = payload.continuation as Record<string, unknown>;
        keys(continuation, ['taskId', 'correlationId']);
        required(
          text(continuation.taskId) &&
            continuation.taskId.length <= 200 &&
            !continuation.taskId.includes('\0') &&
            text(continuation.correlationId) &&
            continuation.correlationId.length <= 200 &&
            !continuation.correlationId.includes('\0') &&
            payload.mode === 'queue',
        );
      }
      if (payload.requireExactSession !== undefined)
        required(typeof payload.requireExactSession === 'boolean');
      if (payload.requireExactTarget !== undefined)
        required(typeof payload.requireExactTarget === 'boolean');
      return;
    case 'input.transfer':
      required(
        session(payload.source) &&
          session(payload.target) &&
          revision(payload.expectedSourceRevision) &&
          revision(payload.expectedTargetRevision) &&
          typeof payload.stopActive === 'boolean' &&
          text(payload.migrationId),
      );
      if (payload.releaseSessionBindings !== undefined) {
        const entries = payload.releaseSessionBindings;
        required(Array.isArray(entries) && entries.length <= 10_000);
        const ids = new Set<string>(),
          requests = new Set<string>();
        for (const value of entries as unknown[]) {
          required(record(value));
          const item = value as Record<string, unknown>;
          keys(item, ['inputId', 'requestId']);
          required(text(item.inputId) && text(item.requestId));
          required(!ids.has(item.inputId as string) && !requests.has(item.requestId as string));
          ids.add(item.inputId as string);
          requests.add(item.requestId as string);
        }
      }
      return;
    case 'input.pause':
    case 'input.resume':
      required(
        session(payload.target) &&
          revision(payload.expectedRevision) &&
          (payload.migrationId === undefined || text(payload.migrationId)),
      );
      return;
    case 'input.defer':
    case 'input.promote':
    case 'input.cancel':
      required(
        session(payload.target) && text(payload.inputId) && revision(payload.expectedRevision),
      );
      return;
    case 'context.compact':
      required(
        session(payload.target) &&
          (payload.instructions === undefined ||
            (typeof payload.instructions === 'string' && payload.instructions.length <= 4000)),
      );
      return;
    case 'child.create':
      required(
        session(payload.parent) &&
          record(payload.parent) &&
          text(payload.parent.agentId) &&
          nullableText(payload.parentTaskId) &&
          text(payload.task) &&
          (payload.parentTaskId === null
            ? payload.expectedParentRevision === null
            : revision(payload.expectedParentRevision)) &&
          (payload.name === undefined || text(payload.name)),
      );
      return;
    case 'child.send':
      required(
        child(payload.target, false) &&
          text(payload.text) &&
          ['queue', 'steer'].includes(String(payload.mode)),
      );
      return;
    case 'child.reply':
      required(
        child(payload.source, false) &&
          text(payload.text) &&
          typeof payload.expectReply === 'boolean',
      );
      return;
    case 'child.stop':
      required(
        child(payload.target, true) &&
          text(payload.taskId) &&
          nullableText(payload.executionId) &&
          revision(payload.expectedTaskRevision) &&
          text(payload.reason),
      );
      return;
    case 'child.unload':
      required(
        child(payload.target, true) &&
          text(payload.reason) &&
          (payload.precondition === undefined ||
            (record(payload.precondition) &&
              Object.keys(payload.precondition).every((key) =>
                ['taskId', 'taskRevision', 'inputRevision'].includes(key),
              ) &&
              text(payload.precondition.taskId) &&
              revision(payload.precondition.taskRevision) &&
              revision(payload.precondition.inputRevision))),
      );
      return;
    case 'child.get':
      required(
        session(payload.parent) &&
          record(payload.parent) &&
          text(payload.parent.agentId) &&
          text(payload.childId),
      );
      return;
    case 'child.list':
      required(
        session(payload.parent) &&
          record(payload.parent) &&
          text(payload.parent.agentId) &&
          (payload.includeUnloaded === undefined || typeof payload.includeUnloaded === 'boolean'),
      );
      return;
    case 'task.stop':
      required(task(payload.target, true) && text(payload.reason));
      return;
    case 'task.resume':
      required(task(payload.target, true));
      return;
    case 'task.get':
      required(text(payload.workspaceId) && text(payload.taskId));
      return;
    case 'execution.list':
      required(task(payload.target, false));
      return;
    case 'execution.invocations':
      required(
        task(payload.target, false) && record(payload.target) && text(payload.target.executionId),
      );
      return;
    case 'owner.answer':
      required(
        task(payload.target, false) &&
          text(payload.ownerRequestId) &&
          revision(payload.expectedRevision) &&
          text(payload.answer),
      );
      return;
    case 'report.get':
      required(text(payload.workspaceId) && text(payload.reportId));
      return;
    default:
      invalid('Unknown Agent service operation.');
  }
}
/** Pure wire validation shared by process transports and the client; it changes no state. */
export function readAgentServiceRequest(value: unknown): AgentServiceRequest {
  const request = serviceWireCopy(value);
  if (
    !record(request) ||
    request.protocol !== AGENT_SERVICE_PROTOCOL ||
    !text(request.requestId) ||
    request.requestId.length > 200 ||
    !['command', 'query'].includes(String(request.kind)) ||
    !text(request.name) ||
    !record(request.payload)
  )
    invalid();
  keys(request, ['protocol', 'kind', 'name', 'requestId', 'generation', 'payload']);
  const definitions = request.kind === 'command' ? commandKeys : queryKeys;
  if (!Object.prototype.hasOwnProperty.call(definitions, request.name))
    invalid('Unknown Agent service operation.');
  required(
    request.name === 'service.start'
      ? request.generation === null
      : isServiceGeneration(request.generation),
  );
  keys(request.payload, (definitions as Record<string, readonly string[]>)[request.name]);
  validatePayload(request.name, request.payload);
  return freezeServiceSnapshot(request) as unknown as AgentServiceRequest;
}
function sameFields(
  value: unknown,
  expected: Record<string, unknown>,
  names: readonly string[],
): boolean {
  return record(value) && names.every((name) => value[name] === expected[name]);
}
function resultBinding(request: AgentServiceRequest, result: unknown): void {
  const payload = request.payload as Record<string, unknown>;
  const sessionFields = ['workspaceId', 'agentId', 'sessionId'];
  const taskFields = [...sessionFields, 'taskId', 'executionId'];
  if (request.name === 'session.image-references') {
    required(record(result));
    const value = result as Record<string, unknown>;
    keys(value, ['current', 'earlier']);
    required(Array.isArray(value.current) && Array.isArray(value.earlier));
    for (const item of [...(value.current as unknown[]), ...(value.earlier as unknown[])]) {
      required(record(item));
      const reference = item as Record<string, unknown>;
      keys(reference, ['imageRef', 'mimeType', 'position', 'label', 'turnsAgo']);
      required(
        typeof reference.imageRef === 'string' &&
          /^image_[a-f0-9]{64}$/.test(reference.imageRef) &&
          isImageReferenceMimeType(reference.mimeType) &&
          Number.isSafeInteger(reference.position) &&
          Number(reference.position) > 0 &&
          (reference.label === undefined ||
            (typeof reference.label === 'string' && reference.label.length <= 200)) &&
          (reference.turnsAgo === undefined ||
            (Number.isSafeInteger(reference.turnsAgo) && Number(reference.turnsAgo) > 0)),
      );
    }
  }
  if (request.name === 'session.results') {
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result, payload.target, sessionFields) &&
        Array.isArray(result.results),
    );
    for (const entry of (result as { results: unknown[] }).results)
      required(
        record(entry) &&
          Number.isInteger(entry.afterTranscriptIndex) &&
          revision(entry.createdAt) &&
          typeof entry.summary === 'string' &&
          record(entry.result) &&
          text(entry.result.id) &&
          entry.result.revision === 1 &&
          text(entry.result.title) &&
          text(entry.result.contentHash),
      );
  }
  if (request.name === 'result.document' && result !== null)
    required(
      record(result) &&
        record(payload.target) &&
        result.workspaceId === payload.target.workspaceId &&
        result.sessionId === payload.target.sessionId &&
        result.id === payload.id &&
        result.revision === payload.revision,
    );
  if (request.name === 'result.source' && result !== null)
    required(
      record(result) && result.id === payload.sourceId && typeof result.content === 'string',
    );
  if (request.name === 'child.resolve' && result !== null) {
    required(
      record(result) &&
        record(payload.target) &&
        result.workspaceId === payload.target.workspaceId &&
        result.ownerAgentId === payload.target.agentId &&
        result.sessionId === payload.target.sessionId &&
        text(result.childId) &&
        text(result.parentAgentId) &&
        text(result.parentSessionId) &&
        nullableText(result.parentTaskId) &&
        ['independent', 'legacy-shared'].includes(String(result.identityMode)) &&
        typeof result.unloaded === 'boolean' &&
        revision(result.revision),
    );
  }
  if (request.name === 'input.get') {
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result, payload.target, sessionFields) &&
        revision(result.revision) &&
        Array.isArray(result.pending),
    );
    // Routing evidence is one fact. An older service omits all of it, and that stays unknown: never
    // default it to "this Session, no migration". A partial or contradictory set must be rejected.
    if (record(result) && record(payload.target)) {
      const target = payload.target;
      const routing = [result.deliveryTarget, result.transfer, result.migrationHolds];
      const declared = routing.filter((value) => value !== undefined).length;
      required(declared === 0 || declared === routing.length);
      if (declared === routing.length)
        required(
          session(result.deliveryTarget) &&
            record(result.transfer) &&
            ['current', 'transferred'].includes(String(result.transfer.status)) &&
            (result.transfer.requestId === null || text(result.transfer.requestId)) &&
            result.deliveryTarget.workspaceId === target.workspaceId &&
            result.deliveryTarget.agentId === target.agentId &&
            (result.transfer.status === 'current'
              ? result.transfer.requestId === null &&
                result.deliveryTarget.sessionId === target.sessionId
              : result.transfer.requestId !== null) &&
            Array.isArray(result.migrationHolds) &&
            result.migrationHolds.every(text),
        );
    }
    if (record(result) && result.recovery !== undefined && result.recovery !== null) {
      required(record(result.recovery));
      const recovery = result.recovery as Record<string, unknown>;
      keys(recovery, [
        'dispatchInputIds',
        'heldOwnerAnswerInputIds',
        'unknownDeliveryInputIds',
        'quarantinedInputIds',
        'quarantinedInputs',
      ]);
      for (const value of [recovery.dispatchInputIds, recovery.heldOwnerAnswerInputIds]) {
        required(Array.isArray(value) && value.every(text) && new Set(value).size === value.length);
      }
      for (const value of [recovery.unknownDeliveryInputIds, recovery.quarantinedInputIds])
        if (value !== undefined)
          required(
            Array.isArray(value) && value.every(text) && new Set(value).size === value.length,
          );
      if (recovery.quarantinedInputs !== undefined) {
        required(Array.isArray(recovery.quarantinedInputs));
        for (const item of recovery.quarantinedInputs as unknown[]) {
          required(record(item) && record(payload.target));
          const entry = item as Record<string, unknown>;
          required(
            entry.workspaceId === (payload.target as Record<string, unknown>).workspaceId &&
              entry.agentId === (payload.target as Record<string, unknown>).agentId &&
              text(entry.sessionId) &&
              text(entry.inputId) &&
              nullableText(entry.requestId) &&
              typeof entry.text === 'string' &&
              revision(entry.createdAt) &&
              ['unknown_delivery', 'dispatch_unconfirmed'].includes(String(entry.reason)) &&
              Array.isArray(entry.batchInputIds) &&
              entry.batchInputIds.every(text) &&
              entry.batchInputIds.includes(entry.inputId) &&
              Array.isArray(entry.images) &&
              entry.images.every(
                (image) =>
                  record(image) &&
                  image.type === 'image' &&
                  text(image.data) &&
                  text(image.mimeType),
              ) &&
              validInputOrigin(entry.source, entry.sender),
          );
        }
      }
    }
    for (const value of (result as { pending: unknown[] }).pending) {
      required(
        record(value) &&
          text(value.inputId) &&
          text(value.requestId) &&
          typeof value.text === 'string' &&
          ['owner', 'host', 'agent'].includes(String(value.source)) &&
          ['queue', 'steer'].includes(String(value.kind)) &&
          revision(value.createdAt) &&
          (value.kind === 'queue'
            ? revision(value.updatedAt) && value.runId === null
            : value.updatedAt === null && nullableText(value.runId)) &&
          nullableText(value.senderAgentId) &&
          nullableText(value.senderSessionId) &&
          validInputOrigin(value.source, value.sender),
      );
      if (record(value) && value.source === 'agent' && record(value.sender))
        required(
          value.senderAgentId === value.sender.agentId &&
            value.senderSessionId === value.sender.sessionId,
        );
      if (record(value) && value.source === 'host')
        required(value.senderAgentId === null && value.senderSessionId === null);
      if (record(value) && value.deliveryState !== undefined)
        required(['pending', 'unknown'].includes(String(value.deliveryState)));
      if (record(value) && value.sessionBound !== undefined)
        required(value.sessionBound === null || typeof value.sessionBound === 'boolean');
    }
  }
  if (request.name === 'input.task.get' && result !== null) {
    required(
      record(result) &&
        record(payload.target) &&
        session(result.target) &&
        sameFields(result.target, payload.target, sessionFields),
    );
    // Same rule as input.get: absent routing evidence stays unknown, a partial set is invalid.
    if (record(result) && record(payload.target)) {
      const target = payload.target;
      const routing = [result.deliveryTarget, result.transfer];
      const declared = routing.filter((value) => value !== undefined).length;
      required(declared === 0 || declared === routing.length);
      if (declared === routing.length)
        required(
          session(result.deliveryTarget) &&
            record(result.transfer) &&
            ['current', 'transferred'].includes(String(result.transfer.status)) &&
            (result.transfer.requestId === null || text(result.transfer.requestId)) &&
            result.deliveryTarget.workspaceId === target.workspaceId &&
            result.deliveryTarget.agentId === target.agentId &&
            (result.transfer.status === 'current'
              ? result.transfer.requestId === null &&
                result.deliveryTarget.sessionId === target.sessionId
              : result.transfer.requestId !== null),
        );
    }
    const link = result as Record<string, unknown>;
    keys(link, [
      'requestId',
      'originalGeneration',
      'target',
      'deliveryTarget',
      'transfer',
      'inputId',
      'requestStatus',
      'source',
      'sender',
      'state',
      'task',
    ]);
    required(
      text(link.requestId) &&
        isServiceGeneration(link.originalGeneration) &&
        (payload.requestId === undefined ||
          (link.requestId === payload.requestId &&
            link.originalGeneration === payload.originalGeneration)) &&
        (payload.inputId === undefined ||
          link.inputId === payload.inputId ||
          (payload.requestId !== undefined &&
            link.inputId === null &&
            link.state === 'request_pending')) &&
        nullableText(link.inputId) &&
        ['pending', 'confirmed', 'failed'].includes(String(link.requestStatus)) &&
        validInputOrigin(link.source, link.sender) &&
        [
          'request_pending',
          'waiting',
          'associated',
          'delivered_unassociated',
          'cancelled',
          'not_applied',
          'unknown',
        ].includes(String(link.state)),
    );
    if (link.state === 'associated') {
      required(
        text(link.inputId) &&
          record(link.task) &&
          (sameFields(link.task, payload.target as Record<string, unknown>, sessionFields) ||
            sameFields(link.task, link.deliveryTarget as Record<string, unknown>, sessionFields)) &&
          text(link.task.taskId),
      );
      keys(link.task as Record<string, unknown>, [...sessionFields, 'taskId']);
    } else required(link.task === null);
    if (
      link.state === 'waiting' ||
      link.state === 'delivered_unassociated' ||
      link.state === 'cancelled'
    )
      required(text(link.inputId));
    if (link.state === 'not_applied')
      required(link.inputId === null && link.requestStatus === 'failed');
  }
  if (request.name === 'context.inspect' && result !== null) {
    required(
      record(result) && record(payload.target) && sameFields(result, payload.target, sessionFields),
    );
    const inspection = result as Record<string, unknown>;
    keys(inspection, [
      'workspaceId',
      'agentId',
      'sessionId',
      'taskId',
      'executionId',
      'state',
      'preparedAt',
      'preparedTaskId',
      'preparedExecutionId',
      'note',
      'model',
      'policy',
      'budget',
      'hashes',
      'manifest',
      'sources',
      'contextSources',
      'totals',
      'baseInstruction',
      'projection',
    ]);
    required(
      ['prepared', 'persisted', 'pinned', 'preview', 'none'].includes(String(inspection.state)) &&
        nullableText(inspection.taskId) &&
        nullableText(inspection.executionId) &&
        nullableText(inspection.preparedTaskId) &&
        nullableText(inspection.preparedExecutionId) &&
        nullableText(inspection.note) &&
        record(inspection.model) &&
        record(inspection.hashes) &&
        Array.isArray(inspection.manifest) &&
        Array.isArray(inspection.sources) &&
        record(inspection.totals),
    );
    if (payload.taskId !== undefined) required(inspection.taskId === payload.taskId);
    if (payload.executionId !== undefined) required(inspection.executionId === payload.executionId);
    if (inspection.contextSources !== null && inspection.contextSources !== undefined) {
      required(record(inspection.contextSources));
      const sources = inspection.contextSources as Record<string, unknown>;
      if (!Array.isArray(sources.sources) || !Array.isArray(sources.files)) invalid();
      for (const file of sources.files as Record<string, unknown>[]) {
        required(
          record(file) &&
            text(file.sourceId) &&
            text(file.rootId) &&
            text(file.relativePath) &&
            ['instruction', 'replace-base', 'context'].includes(String(file.assembly)) &&
            ['included', 'skipped', 'truncated', 'error'].includes(String(file.status)),
        );
        if (payload.includeText !== true) required(!('content' in file));
        else if (file.status === 'included' || file.status === 'truncated')
          required(typeof file.content === 'string');
        else required(!('content' in file));
      }
    }
  }
  if (request.name === 'execution.invocations') {
    required(
      record(result) &&
        record(payload.target) &&
        Array.isArray(result.items) &&
        nullableText(result.nextCursor),
    );
    const page = result as Record<string, unknown>;
    keys(page, ['items', 'nextCursor']);
    for (const value of page.items as unknown[]) {
      required(
        record(value) && sameFields(value, payload.target as Record<string, unknown>, taskFields),
      );
      const invocation = value as Record<string, unknown>;
      keys(invocation, [
        ...taskFields,
        'invocationId',
        'processGeneration',
        'toolName',
        'effectClass',
        'pluginId',
        'pluginVersion',
        'implementationHash',
        'manifestHash',
        'actionRef',
        'toolSchemaVersion',
        'inputSchemaFingerprint',
        'resultSchemaId',
        'resultVersion',
        'state',
        'effect',
        'resultStatus',
        'receipt',
        'lateResponse',
        'startedAt',
        'settledAt',
      ]);
      required(
        text(invocation.invocationId) &&
          text(invocation.toolName) &&
          (invocation.processGeneration === null ||
            isServiceGeneration(invocation.processGeneration)) &&
          ['read', 'write', 'unknown'].includes(String(invocation.effectClass)) &&
          nullableText(invocation.pluginId) &&
          nullableText(invocation.pluginVersion) &&
          nullableText(invocation.implementationHash) &&
          nullableText(invocation.manifestHash) &&
          nullableText(invocation.actionRef) &&
          nullableText(invocation.toolSchemaVersion) &&
          (invocation.inputSchemaFingerprint === null ||
            (typeof invocation.inputSchemaFingerprint === 'string' &&
              /^[a-f0-9]{64}$/.test(invocation.inputSchemaFingerprint))) &&
          nullableText(invocation.resultSchemaId) &&
          (invocation.resultVersion === null ||
            (revision(invocation.resultVersion) && Number(invocation.resultVersion) > 0)) &&
          ['pending', 'returned', 'failed', 'unknown', 'not_applied'].includes(
            String(invocation.state),
          ) &&
          [
            'observed',
            'committed',
            'selected',
            'queued',
            'not_applied',
            'partial',
            'unknown',
          ].includes(String(invocation.effect)) &&
          (invocation.resultStatus === null ||
            ['returned', 'failed', 'partial', 'unknown', 'pending'].includes(
              String(invocation.resultStatus),
            )) &&
          typeof invocation.lateResponse === 'boolean' &&
          revision(invocation.startedAt) &&
          (invocation.settledAt === null || revision(invocation.settledAt)),
      );
      if (invocation.pluginId !== null)
        required(
          text(invocation.pluginId) &&
            text(invocation.pluginVersion) &&
            typeof invocation.manifestHash === 'string' &&
            /^[a-f0-9]{64}$/.test(invocation.manifestHash) &&
            (invocation.implementationHash === null ||
              (typeof invocation.implementationHash === 'string' &&
                /^[a-f0-9]{64}$/.test(invocation.implementationHash))) &&
            text(invocation.actionRef) &&
            text(invocation.toolSchemaVersion) &&
            text(invocation.resultSchemaId) &&
            revision(invocation.resultVersion) &&
            Number(invocation.resultVersion) > 0,
        );
      if (invocation.receipt !== null) {
        required(record(invocation.receipt));
        const receipt = invocation.receipt as Record<string, unknown>;
        keys(receipt, [
          'kind',
          'id',
          'invocationId',
          'toolName',
          'schemaId',
          'resultVersion',
          'status',
          'effect',
          'valid',
          'dispatch',
          'dataDigest',
          'reasonCode',
          'authority',
        ]);
        required(
          ['effect', 'pre_dispatch'].includes(String(receipt.kind)) &&
            receipt.id === invocation.invocationId &&
            receipt.invocationId === invocation.invocationId &&
            receipt.toolName === invocation.toolName &&
            receipt.schemaId === invocation.resultSchemaId &&
            receipt.resultVersion === invocation.resultVersion &&
            receipt.valid === true &&
            ['not_dispatched', 'dispatched'].includes(String(receipt.dispatch)) &&
            (receipt.effect === 'not_applied'
              ? receipt.dispatch === 'not_dispatched' && receipt.status === 'failed'
              : receipt.dispatch === 'dispatched') &&
            ['returned', 'failed', 'partial', 'unknown', 'pending'].includes(
              String(receipt.status),
            ) &&
            [
              'observed',
              'committed',
              'selected',
              'queued',
              'not_applied',
              'partial',
              'unknown',
            ].includes(String(receipt.effect)),
        );
        if (receipt.kind === 'pre_dispatch')
          required(
            receipt.authority === 'miao.agent.pre-dispatch/1' &&
              receipt.effect === 'not_applied' &&
              text(receipt.reasonCode),
          );
        else
          required(
            typeof receipt.dataDigest === 'string' && /^[a-f0-9]{64}$/.test(receipt.dataDigest),
          );
      }
      if (invocation.state === 'not_applied')
        required(
          invocation.effect === 'not_applied' &&
            record(invocation.receipt) &&
            invocation.receipt.effect === 'not_applied' &&
            invocation.receipt.dispatch === 'not_dispatched',
        );
    }
  }
  if (request.name === 'skills.refresh') {
    required(
      record(result) && record(payload.target) && sameFields(result, payload.target, sessionFields),
    );
    const preview = result as Record<string, unknown>;
    keys(preview, [
      ...sessionFields,
      'digest',
      'refreshedAt',
      'taskId',
      'taskPinned',
      'skills',
      'issueCount',
    ]);
    required(
      typeof preview.digest === 'string' &&
        /^[a-f0-9]{64}$/.test(preview.digest) &&
        revision(preview.refreshedAt) &&
        nullableText(preview.taskId) &&
        typeof preview.taskPinned === 'boolean' &&
        (preview.taskPinned !== true || text(preview.taskId)) &&
        revision(preview.issueCount) &&
        Array.isArray(preview.skills),
    );
    const ids = new Set<string>(),
      names = new Set<string>();
    for (const item of preview.skills as unknown[]) {
      required(record(item));
      const summary = item as Record<string, unknown>;
      keys(summary, ['id', 'name', 'description', 'version', 'modelInvocable', 'userInvocable']);
      required(
        text(summary.id) &&
          text(summary.name) &&
          typeof summary.description === 'string' &&
          revision(summary.version) &&
          Number(summary.version) > 0 &&
          typeof summary.modelInvocable === 'boolean' &&
          typeof summary.userInvocable === 'boolean',
      );
      const id = summary.id as string,
        name = (summary.name as string).trim().toLowerCase();
      required(!ids.has(id) && !names.has(name));
      ids.add(id);
      names.add(name);
    }
  }
  if (request.kind === 'command' && request.name === 'session.create')
    required(record(result) && sameFields(result.session, payload, ['workspaceId', 'agentId']));
  if (request.kind === 'command' && request.name === 'identity.rename') {
    required(
      record(result) &&
        record(result.identity) &&
        sameFields(result.identity, payload, ['workspaceId', 'agentId', 'name']) &&
        revision(result.identity.revision) &&
        Number(result.identity.revision) > Number(payload.expectedRevision),
    );
  }
  if (request.kind === 'command' && request.name === 'identity.bind') {
    required(
      record(result) &&
        record(result.identity) &&
        sameFields(result.identity, payload, ['workspaceId', 'agentId']) &&
        revision(result.identity.revision),
    );
    const binding = result as {
      outcome: unknown;
      reason?: unknown;
      identity: Record<string, unknown>;
    };
    if (binding.outcome === 'bound')
      required(
        sameFields(binding.identity, payload, ['bindingId']) &&
          Number(binding.identity.revision) > Number(payload.expectedRevision),
      );
    else
      required(
        binding.outcome === 'not_applied' &&
          ['busy', 'unresolved_effect'].includes(String(binding.reason)),
      );
  }
  if (request.name === 'session.model.select') {
    required(
      record(result) &&
        record(payload.target) &&
        record(payload.model) &&
        sameFields(result.session, payload.target, sessionFields),
    );
    const selected = (result as { session: Record<string, unknown> }).session;
    required(
      record(selected.model) &&
        sameFields(selected.model, payload.model as Record<string, unknown>, [
          'providerId',
          'modelId',
          'api',
          'thinkingLevel',
          'maxOutputTokens',
        ]) &&
        revision(selected.revision),
    );
  }
  if (request.name === 'task.stop')
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result.target, payload.target, taskFields) &&
        text(result.taskStatus) &&
        typeof result.admissionClosed === 'boolean' &&
        typeof result.activeExecutions === 'number' &&
        typeof result.drained === 'boolean' &&
        (result.unsettled === null ||
          (Number.isSafeInteger(result.unsettled) && Number(result.unsettled) >= 0)),
    );
  // Resuming continues the Task in a new Execution, so only the Task identity must match.
  if (request.name === 'task.resume')
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result.task, payload.target, [...sessionFields, 'taskId']),
    );
  if (request.name === 'child.stop') {
    const child = payload.target as Record<string, unknown>;
    required(
      record(result) &&
        sameFields(
          result.target,
          {
            workspaceId: child.workspaceId,
            agentId: child.ownerAgentId,
            sessionId: child.sessionId,
            taskId: payload.taskId,
            executionId: payload.executionId,
          },
          taskFields,
        ),
    );
  }
  if (request.name === 'input.send')
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result.target, payload.target, sessionFields) &&
        validInputOrigin(result.source, result.sender) &&
        text(result.inputId) &&
        (result.applied === payload.mode ||
          result.applied === 'prompt' ||
          (result.applied === 'queue' &&
            (payload.mode === 'steer' || payload.mode === 'interrupt'))),
    );
  if (request.name === 'input.cancel') {
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result.target, payload.target, sessionFields) &&
        result.inputId === payload.inputId &&
        result.expectedRevision === payload.expectedRevision &&
        revision(result.revision) &&
        [
          'cancelled',
          'already_cancelled',
          'delivered',
          'admitted',
          'batched',
          'pending_steer',
          'unknown',
          'not_found',
        ].includes(String(result.outcome)) &&
        nullableText(result.taskId) &&
        (result.batchInputIds === null ||
          (Array.isArray(result.batchInputIds) && result.batchInputIds.every(text))),
    );
    if (record(result) && result.outcome === 'batched')
      required(
        Array.isArray(result.batchInputIds) &&
          result.batchInputIds.length > 1 &&
          result.batchInputIds.includes(payload.inputId),
      );
    if (record(result) && result.outcome === 'admitted') required(text(result.taskId));
    if (
      record(result) &&
      (result.outcome === 'cancelled' || result.outcome === 'already_cancelled')
    )
      required(
        result.taskId === null &&
          Array.isArray(result.batchInputIds) &&
          result.batchInputIds.length === 0,
      );
  }
  if (request.name === 'context.compact') {
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result.target, payload.target, sessionFields) &&
        (result.compaction === null ||
          (record(result.compaction) &&
            ['compacted', 'no-op', 'failed', 'cancelled'].includes(
              String(result.compaction.outcome),
            ) &&
            ['manual', 'threshold', 'overflow', 'length'].includes(
              String(result.compaction.reason),
            ) &&
            revision(result.compaction.operationId) &&
            revision(result.compaction.selectedStartIndex) &&
            revision(result.compaction.selectedEndIndex) &&
            revision(result.compaction.retainedStartIndex))),
    );
  }
  if (request.name === 'child.send' || request.name === 'child.reply') {
    const child = (request.name === 'child.send' ? payload.target : payload.source) as Record<
      string,
      unknown
    >;
    required(
      record(result) &&
        validInputOrigin(result.source, result.sender) &&
        sameFields(
          result.target,
          request.name === 'child.send'
            ? {
                workspaceId: child.workspaceId,
                agentId: child.ownerAgentId,
                sessionId: child.sessionId,
              }
            : {
                workspaceId: child.workspaceId,
                agentId: child.parentAgentId,
                sessionId: child.parentSessionId,
              },
          sessionFields,
        ),
    );
  }
  if (request.name === 'owner.answer')
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result.request, payload.target, taskFields) &&
        record(result.request) &&
        result.request.requestId === payload.ownerRequestId &&
        result.request.answer === payload.answer,
    );
  if (request.name === 'child.unload')
    required(
      record(result) &&
        record(payload.target) &&
        sameFields(result.child, payload.target, [
          'workspaceId',
          'childId',
          'ownerAgentId',
          'sessionId',
          'parentAgentId',
          'parentSessionId',
          'parentTaskId',
        ]) &&
        result.unloaded === true &&
        result.historyRetained === true,
    );
  if (request.name === 'child.create') {
    const parent = payload.parent as Record<string, unknown>;
    required(
      record(result) &&
        record(result.child) &&
        record(result.task) &&
        typeof result.created === 'boolean',
    );
    const output = result as Record<string, unknown>,
      child = output.child as Record<string, unknown>,
      createdTask = output.task as Record<string, unknown>;
    required(
      child.workspaceId === parent.workspaceId &&
        child.parentAgentId === parent.agentId &&
        child.parentSessionId === parent.sessionId &&
        child.parentTaskId === payload.parentTaskId &&
        text(child.ownerAgentId) &&
        text(child.childId) &&
        text(child.sessionId) &&
        ['independent', 'legacy-shared'].includes(String(child.identityMode)) &&
        sameFields(
          createdTask,
          {
            workspaceId: child.workspaceId,
            agentId: child.ownerAgentId,
            sessionId: child.sessionId,
          },
          sessionFields,
        ) &&
        createdTask.parentTaskId === payload.parentTaskId,
    );
    if (output.created === true)
      required(child.identityMode === 'independent' && child.ownerAgentId !== parent.agentId);
  }
  if (request.name === 'request.get' && result !== null)
    required(
      record(result) &&
        result.requestId === payload.requestId &&
        isServiceGeneration(result.generation) &&
        result.generation === (payload.originalGeneration ?? request.generation) &&
        revision(result.revision) &&
        ['pending', 'confirmed', 'failed'].includes(String(result.status)) &&
        (result.response === null ||
          (record(result.response) &&
            result.response.requestId === payload.requestId &&
            result.response.generation === result.generation)),
    );
}
export function readAgentServiceResponse(
  value: unknown,
  request: AgentServiceRequest,
): AgentServiceResponse {
  const response = serviceWireCopy(value);
  if (
    !record(response) ||
    response.protocol !== AGENT_SERVICE_PROTOCOL ||
    response.kind !== 'response' ||
    response.operation !== request.kind ||
    response.name !== request.name ||
    response.requestId !== request.requestId ||
    !isServiceGeneration(response.generation) ||
    typeof response.ok !== 'boolean'
  )
    invalid();
  keys(response, [
    'protocol',
    'kind',
    'operation',
    'name',
    'requestId',
    'generation',
    'ok',
    response.ok ? 'result' : 'error',
  ]);
  if (request.generation !== null && response.generation !== request.generation)
    throw new AgentServiceProtocolError(
      'AGENT_SERVICE_GENERATION_MISMATCH',
      'The response belongs to a different Agent service generation.',
    );
  if (!response.ok) {
    if (
      !record(response.error) ||
      !text(response.error.code) ||
      typeof response.error.message !== 'string' ||
      !['never', 'same-request', 'after-query'].includes(String(response.error.retry)) ||
      (response.error.effect !== undefined &&
        ![
          'observed',
          'committed',
          'selected',
          'queued',
          'not_applied',
          'partial',
          'unknown',
        ].includes(String(response.error.effect)))
    )
      invalid();
  } else {
    if (!('result' in response)) invalid();
    resultBinding(request, response.result);
    if (request.kind === 'command' && request.name !== 'service.start') {
      if (
        !record(response.result) ||
        response.result.durable !== true ||
        response.result.requestId !== request.requestId ||
        response.result.generation !== response.generation
      )
        invalid('The command has no matching durable acknowledgement.');
    }
    if (
      request.name === 'service.start' ||
      request.name === 'service.status' ||
      request.name === 'service.ready'
    ) {
      if (
        !record(response.result) ||
        response.result.generation !== response.generation ||
        !revision(response.result.revision) ||
        !['starting', 'ready', 'closing', 'closed', 'failed'].includes(
          String(response.result.state),
        )
      )
        invalid();
      if (
        request.name === 'service.ready' &&
        (response.result.state !== 'ready' ||
          response.result.recoveryCompleted !== true ||
          response.result.admissionOpen !== true)
      )
        invalid('Startup recovery has not confirmed readiness.');
    }
    if (
      request.name === 'service.close' &&
      (!record(response.result) ||
        response.result.closed !== true ||
        response.result.admissionClosed !== true ||
        response.result.drained !== true)
    )
      invalid('The Agent service has not confirmed drain and close.');
    if (
      request.name === 'task.stop' &&
      (!record(response.result) ||
        typeof response.result.admissionClosed !== 'boolean' ||
        typeof response.result.drained !== 'boolean' ||
        !(
          response.result.pendingResourceOperations === null ||
          (Number.isSafeInteger(response.result.pendingResourceOperations) &&
            Number(response.result.pendingResourceOperations) >= 0)
        ) ||
        !(
          response.result.unsettled === null ||
          (Number.isSafeInteger(response.result.unsettled) &&
            Number(response.result.unsettled) >= 0)
        ) ||
        !Array.isArray(response.result.unresolvedEffects))
    )
      invalid('The stop receipt has no confirmable state.');
    if (
      request.name === 'child.stop' &&
      (!record(response.result) ||
        response.result.admissionClosed !== true ||
        typeof response.result.drained !== 'boolean' ||
        !Array.isArray(response.result.unresolvedEffects))
    )
      invalid('The cancellation has no durable admission acknowledgement.');
  }
  return freezeServiceSnapshot(response) as unknown as AgentServiceResponse;
}
const events = new Set([
  'service.changed',
  'identity.changed',
  'session.changed',
  'input.changed',
  'input.delivered',
  'child.changed',
  'task.changed',
  'execution.changed',
  'owner.changed',
  'report.available',
  'activity.event',
]);
export function readAgentServiceEvent(value: unknown): AgentServiceEvent {
  const event = serviceWireCopy(value);
  if (
    !record(event) ||
    event.protocol !== AGENT_SERVICE_PROTOCOL ||
    event.kind !== 'event' ||
    !events.has(String(event.name)) ||
    !isServiceGeneration(event.generation) ||
    !revision(event.sequence) ||
    (event.previousSequence !== undefined && !revision(event.previousSequence)) ||
    !record(event.payload)
  )
    invalid();
  keys(event, [
    'protocol',
    'kind',
    'name',
    'generation',
    'sequence',
    'previousSequence',
    'payload',
  ]);
  if (event.name === 'activity.event') {
    const payload = event.payload;
    if (
      !text(payload.workspaceId) ||
      !text(payload.sessionId) ||
      (payload.agentId !== null && !text(payload.agentId)) ||
      !record(payload.event) ||
      payload.event.sessionId !== payload.sessionId ||
      !text(payload.event.type) ||
      ![
        'agent-started',
        'agent-failed',
        'text-delta',
        'thinking-delta',
        'message-completed',
        'tool-started',
        'tool-progress',
        'tool-completed',
        'tool-failed',
        'tool-batch-completed',
        'context-compacting',
        'context-compacted',
        'inline-result-published',
      ].includes(payload.event.type)
    )
      invalid();
  }
  return freezeServiceSnapshot(event) as unknown as AgentServiceEvent;
}
