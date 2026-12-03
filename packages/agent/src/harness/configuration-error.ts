import { z } from 'zod';
import { AgentRuntimeError } from '../errors/agent-errors';
export type ConfigurationStage = 'read' | 'validate' | 'seal';
export const ConfigurationProblemSchema = z
  .object({
    issue: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/),
    source: z.string().min(1).max(300),
    stage: z.enum(['read', 'validate', 'seal']),
    field: z.string().max(200).optional(),
    line: z.number().int().positive().optional(),
    column: z.number().int().positive().optional(),
    repair: z.string().max(700),
    retry: z.enum(['same-task', 'restart-task']),
    taskId: z.string().max(200).optional(),
  })
  .strict();
export type ConfigurationProblem = z.infer<typeof ConfigurationProblemSchema>;
/** Only allowlisted diagnostics cross the process/UI boundary; raw YAML and exceptions stay out. */
export class HarnessConfigurationError extends AgentRuntimeError {
  readonly problem: ConfigurationProblem;
  constructor(input: ConfigurationProblem) {
    const problem = ConfigurationProblemSchema.parse(input);
    super(
      'HARNESS_CONFIGURATION_ERROR',
      `${problem.source}${problem.field ? ' · ' + problem.field : ''}${problem.line ? ` · line ${problem.line}${problem.column ? ', column ' + problem.column : ''}` : ''}: ${problem.repair} (${problem.issue}). After repair, ${problem.retry === 'restart-task' ? 'stop the old task and start a new one' : 'send the original pending message or retry the original task'}; no model or task tool was started.`,
      { configuration: problem },
    );
    this.problem = problem;
  }
}
const repairs: Record<string, string> = {
  INVALID_UTF8: 'Save the file as valid UTF-8 without ignoring or replacing corrupted bytes.',
  MARKDOWN_HEADER_UNTERMINATED: 'Add the closing --- delimiter to the YAML header.',
  HARNESS_DUPLICATE_SKILL:
    'Give user skills IDs and names that do not conflict with built-in or other skills.',
  SKILL_PATH_ID_MISMATCH: 'Make the skill directory name match the frontmatter id.',
  SKILL_BODY_EMPTY: 'Add the skill body.',
  SKILL_TOO_LARGE: 'Reduce the skill file to at most 256 KiB.',
  HARNESS_SNAPSHOT_CORRUPT:
    'Preserve the invalid task snapshot, stop the old task, and start a new task with valid configuration.',
  LEGACY_CONTENT_MISMATCH:
    'The old task pins different skill versions. Restore compatible selections or stop it and start a new task.',
  HARNESS_PREPARATION_CANCELLED:
    'The task was stopped. Keep the current files and start a new task if needed.',
  CONTEXT_DISCOVERY_SOURCE_ID_DUPLICATE: 'Use a unique stable id for each context source.',
  CONTEXT_DISCOVERY_ROOT_UNKNOWN: 'Declare an existing root id for the source.',
  CONTEXT_DISCOVERY_ROOT_ID_DUPLICATE: 'Use a unique stable id for each context root.',
  CONTEXT_DISCOVERY_ROOT_PATH_INVALID:
    'Use an absolute path for a Host root and a safe relative path inside scopeRoot for a workspace root.',
  CONTEXT_DISCOVERY_NAME_INVALID:
    'Use a relative filename without .., an absolute path, or empty segments.',
  CONTEXT_DISCOVERY_BOUNDARY_INVALID:
    'Provide an absolute boundary containing the root for parents discovery.',
  CONTEXT_DISCOVERY_LIMIT_INVALID:
    'Set maxDepth and maxBytes to positive integers within the permitted range.',
  CONTEXT_DISCOVERY_DUPLICATE: 'Declare each real file in only one context source.',
  CONTEXT_DISCOVERY_REPLACE_CONFLICT: 'Enable at most one replace-base file per task.',
};
export function configurationError(
  error: unknown,
  context: {
    source?: string;
    stage?: ConfigurationStage;
    taskId?: string;
    field?: string;
  } = {},
): HarnessConfigurationError {
  if (error instanceof HarnessConfigurationError)
    return new HarnessConfigurationError({
      ...error.problem,
      ...(context.taskId ? { taskId: context.taskId } : {}),
    });
  const value = error as {
    message?: unknown;
    code?: unknown;
    issues?: Array<{
      path?: Array<string | number>;
    }>;
    linePos?: Array<{
      line: number;
      col: number;
    }>;
  };
  const raw = typeof value?.message === 'string' ? value.message : '';
  const issue =
    /^([A-Z][A-Z0-9_]+)(?=:|$)/.exec(raw)?.[1] ??
    (value?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
      ? 'INVALID_UTF8'
      : typeof value?.code === 'string' && ['ENOENT', 'EACCES', 'EPERM'].includes(value.code)
        ? value.code
        : Array.isArray(value?.issues)
          ? 'INVALID_FIELDS'
          : value?.linePos
            ? 'INVALID_YAML'
            : 'CONFIGURATION_INVALID');
  const location = value?.linePos?.[0];
  const field =
    context.field ??
    value?.issues?.[0]?.path
      ?.map((part) =>
        String(part)
          .replace(/[^a-zA-Z0-9_-]/g, '')
          .slice(0, 60),
      )
      .join('.');
  const source = (
    issue.endsWith('SNAPSHOT_CORRUPT')
      ? 'Task-pinned snapshot (application managed)'
      : (context.source ??
        (context.stage === 'seal'
          ? 'Task-pinned record (application managed)'
          : 'Harness configuration'))
  )
    .replace(/[\r\n\t]/g, ' ')
    .slice(0, 300);
  return new HarnessConfigurationError({
    issue,
    source,
    stage: context.stage ?? 'validate',
    ...(field ? { field } : {}),
    ...(location ? { line: location.line, column: location.col } : {}),
    repair:
      repairs[issue] ??
      (context.stage === 'seal'
        ? 'Check storage write access and free space, retain the configuration, and retry without automatically rewriting rules.'
        : issue === 'ENOENT'
          ? 'Restore the selected configuration file or correct the explicit path.'
          : issue === 'INVALID_YAML'
            ? 'Fix the YAML syntax while preserving the body and existing selections.'
            : issue === 'INVALID_FIELDS'
              ? 'Check configuration fields, skill paths, and metadata format.'
              : 'Have the owner check the configuration format and read access; retain the original file and retry.'),
    retry:
      issue === 'HARNESS_PREPARATION_CANCELLED' || issue.endsWith('SNAPSHOT_CORRUPT')
        ? 'restart-task'
        : 'same-task',
    ...(context.taskId ? { taskId: context.taskId } : {}),
  });
}
