export type OfficialToolKind = 'atomic' | 'flow' | 'control' | 'development';

export type OfficialToolEffect =
  | 'read_browser'
  | 'navigate_browser'
  | 'write_platform'
  | 'read_file'
  | 'write_file'
  | 'read_record'
  | 'write_record'
  | 'network_request'
  | 'model_call'
  | 'owner_interaction'
  | 'control_execution'
  | 'presentation';

export interface OfficialToolContract {
  readonly id: string;
  readonly name: string;
  readonly owner: 'framework';
  readonly contractVersion: number;
  readonly implementationVersion: number;
  readonly kind: OfficialToolKind;
  readonly effects: readonly OfficialToolEffect[];
  readonly resource: 'browser' | 'workspace-files' | 'agent' | 'independent-read';
  readonly retry: 'read-again' | 'idempotency-key' | 'observe-before-retry' | 'explicit';
  readonly resultSchemaId: string;
  readonly resultVersion: number;
  /** Type of evidence the implementation must return; not a claim that it has succeeded. */
  readonly result:
    | 'observation'
    | 'artifact'
    | 'record'
    | 'execution'
    | 'answer'
    | 'judgment'
    | 'presentation';
}

const entries: Record<string, OfficialToolContract> = {};
for (const name of ['exec', 'file_read', 'file_write', 'file_edit']) {
  const read = name === 'file_read';
  entries[name] = Object.freeze({
    id: `miao.native.${name}`,
    name,
    owner: 'framework',
    contractVersion: 1,
    implementationVersion: 1,
    kind: 'atomic',
    effects: Object.freeze(
      read
        ? ['read_file']
        : name === 'exec'
          ? ['control_execution', 'read_file', 'write_file', 'network_request']
          : ['write_file'],
    ),
    resource: 'workspace-files',
    retry: read ? 'read-again' : 'observe-before-retry',
    resultSchemaId: 'miao.file-exec.result/1',
    resultVersion: 1,
    result: read ? 'observation' : name === 'exec' ? 'execution' : 'artifact',
  }) as OfficialToolContract;
}
entries.present_result = Object.freeze({
  id: 'miao.native.present_result',
  name: 'present_result',
  owner: 'framework',
  contractVersion: 1,
  implementationVersion: 1,
  kind: 'control',
  effects: Object.freeze(['presentation']),
  resource: 'agent',
  retry: 'explicit',
  resultSchemaId: 'miao.presentation.result/1',
  resultVersion: 1,
  result: 'presentation',
}) as OfficialToolContract;
entries.agent_message_parent = Object.freeze({
  id: 'miao.native.agent_message_parent',
  name: 'agent_message_parent',
  owner: 'framework',
  contractVersion: 1,
  implementationVersion: 1,
  kind: 'control',
  effects: Object.freeze(['write_record']),
  resource: 'agent',
  retry: 'idempotency-key',
  resultSchemaId: 'miao.agent.message.result/1',
  resultVersion: 1,
  result: 'record',
}) as OfficialToolContract;
entries.agent_unload_task = Object.freeze({
  id: 'miao.native.agent_unload_task',
  name: 'agent_unload_task',
  owner: 'framework',
  contractVersion: 1,
  implementationVersion: 1,
  kind: 'control',
  effects: Object.freeze(['control_execution']),
  resource: 'agent',
  retry: 'explicit',
  resultSchemaId: 'miao.agent.unload.result/1',
  resultVersion: 1,
  result: 'execution',
}) as OfficialToolContract;
for (const name of ['agent_tasks_list', 'agent_task_read_report']) {
  entries[name] = Object.freeze({
    id: `miao.native.${name}`,
    name,
    owner: 'framework',
    contractVersion: 1,
    implementationVersion: 1,
    kind: 'atomic',
    effects: Object.freeze(['read_record']),
    resource: 'agent',
    retry: 'read-again',
    resultSchemaId: 'miao.agent.observation.result/1',
    resultVersion: 1,
    result: 'observation',
  }) as OfficialToolContract;
}
export const OFFICIAL_TOOL_CONTRACTS: Readonly<Record<string, OfficialToolContract>> =
  Object.freeze(entries);
export const RETIRED_TOOL_NAMES: readonly string[] = Object.freeze([
  'terminal_exec',
  'terminal_wait',
  'terminal_cancel',
]);
export function officialToolContract(name: string): OfficialToolContract | null {
  return entries[name] ?? null;
}
export function resolveToolContract(name: string, _input?: unknown): OfficialToolContract | null {
  return officialToolContract(name);
}
export function toolUnavailableReason(name: string, _input?: unknown): string | null {
  return RETIRED_TOOL_NAMES.includes(name) ? `TOOL_RETIRED: ${name}` : null;
}
export function toolAuditEffect(
  name: string,
  _input?: unknown,
): 'read' | 'write' | 'navigate' | 'interaction' | 'unknown' {
  return ['file_read', 'agent_tasks_list', 'agent_task_read_report'].includes(name)
    ? 'read'
    : [
          'file_write',
          'file_edit',
          'exec',
          'present_result',
          'agent_message_parent',
          'agent_unload_task',
        ].includes(name)
      ? 'write'
      : 'unknown';
}

export type OfficialToolDependency = Pick<
  OfficialToolContract,
  'id' | 'contractVersion' | 'implementationVersion' | 'resultSchemaId' | 'resultVersion'
>;

/** Compatibility is checked against official release semantics, never silently upgraded. */
export function checkOfficialToolDependency(
  name: string,
  expected: OfficialToolDependency,
): string[] {
  const actual = officialToolContract(name);
  if (!actual || toolUnavailableReason(name)) return ['CAPABILITY_UNAVAILABLE'];
  return (
    ['id', 'contractVersion', 'implementationVersion', 'resultSchemaId', 'resultVersion'] as const
  )
    .filter((key) => expected[key] !== actual[key])
    .map((key) => `TOOL_DEPENDENCY_MISMATCH:${key}`);
}
