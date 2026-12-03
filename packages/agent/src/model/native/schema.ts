import { Check, Errors } from 'typebox/value';
import type { Static, TSchema } from 'typebox';
import type { Tool, ToolCall } from './types';

export { Type } from 'typebox';
export type { Static, TSchema } from 'typebox';

/** Validate the actual invocation without deleting unknown fields or rewriting input. */
export function validateToolArguments<T extends TSchema>(
  tool: Tool<T>,
  call: Pick<ToolCall, 'id' | 'name' | 'arguments'> & { type?: 'toolCall' },
): Static<T> {
  if (call.name !== tool.name)
    throw new Error(`TOOL_NAME_MISMATCH: Expected ${tool.name}, received ${call.name}`);
  try {
    if (Check(tool.parameters, call.arguments)) return call.arguments as Static<T>;
    const issues = Errors(tool.parameters, call.arguments)
      .map((error) => {
        const issue = error as { instancePath?: string; message?: string };
        return `${issue.instancePath || '/'} ${issue.message ?? 'Invalid argument'}`;
      })
      .slice(0, 12)
      .join('; ');
    throw new Error(`TOOL_ARGUMENTS_INVALID (${tool.name}): ${issues}`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('TOOL_ARGUMENTS_INVALID')) throw error;
    throw new Error(
      `TOOL_SCHEMA_INVALID (${tool.name}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
