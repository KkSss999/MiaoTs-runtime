import { Type } from '../model/native/index';
import {
  AgentReportContentSchema,
  renderAgentReportMarkdown,
  type AgentReportContent,
} from '../foundation/contracts/index';
import { AgentRuntimeError } from '../errors/agent-errors';

import { OFFICIAL_HARNESS_CONTENT } from './profiles';
export const HARNESS_REPORT_INSTRUCTIONS = OFFICIAL_HARNESS_CONTENT.instruction('reporting').text;

export function reportContentParameters() {
  const text = Type.String({ minLength: 1, maxLength: 2000 });
  const items = () => Type.Optional(Type.Array(text, { maxItems: 20 }));
  return Type.Object(
    {
      formatVersion: Type.Optional(Type.Literal(1)),
      conclusion: Type.String({
        minLength: 1,
        maxLength: 600,
        description: 'Short conclusion, not a bracketed pseudo-heading.',
      }),
      observations: items(),
      inferences: items(),
      actions: Type.Optional(
        Type.Array(
          Type.Object(
            {
              description: text,
              status: Type.Union([
                Type.Literal('completed'),
                Type.Literal('not_performed'),
                Type.Literal('unconfirmed'),
              ]),
            },
            { additionalProperties: false },
          ),
          { maxItems: 20 },
        ),
      ),
      evidence: Type.Optional(
        Type.Array(
          Type.Object(
            {
              label: Type.String({ minLength: 1, maxLength: 200 }),
              url: Type.Optional(
                Type.String({ maxLength: 2048, description: 'HTTP/HTTPS source URL.' }),
              ),
              quote: Type.Optional(Type.String({ minLength: 1, maxLength: 3000 })),
            },
            { additionalProperties: false },
          ),
          { maxItems: 20 },
        ),
      ),
      unfinished: items(),
      nextSteps: items(),
    },
    { additionalProperties: false },
  );
}

export function readReportContent(input: unknown): AgentReportContent {
  const result = AgentReportContentSchema.safeParse(input);
  if (!result.success)
    throw new AgentRuntimeError('INVALID_COMMAND', 'Invalid structured report content.', {
      issues: result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    });
  return result.data;
}

export function reportBody(
  content: unknown,
  legacy: unknown,
): { markdown: string; reportContent?: AgentReportContent } {
  if (content !== undefined) {
    const reportContent = readReportContent(content);
    return { markdown: renderAgentReportMarkdown(reportContent), reportContent };
  }
  if (typeof legacy !== 'string' || !legacy.trim())
    throw new AgentRuntimeError(
      'INVALID_COMMAND',
      'A report needs reportContent or a legacy Markdown body.',
    );
  return { markdown: legacy };
}
