// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

const item = z.string().trim().min(1).max(2000);

const items = z.array(item).max(20).default([]);

/** Agent-authored content only. Sender, timestamps and work identity belong to the host. */
export const AgentReportContentSchema = z
  .object({
    formatVersion: z.literal(1).default(1),
    conclusion: z.string().trim().min(1).max(600),
    observations: items,
    inferences: items,
    actions: z
      .array(
        z
          .object({
            description: item,
            status: z.enum(['completed', 'not_performed', 'unconfirmed']),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    evidence: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(200),
            url: z
              .string()
              .url()
              .max(2048)
              .refine(
                (url) => ['http:', 'https:'].includes(new URL(url).protocol),
                'Evidence URLs must use HTTP or HTTPS.',
              )
              .optional(),
            quote: z.string().min(1).max(3000).optional(),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    unfinished: items,
    nextSteps: items,
  })
  .strict()
  .refine((report) => JSON.stringify(report).length <= 90000, 'Report content is too large.');

export type AgentReportContent = z.infer<typeof AgentReportContentSchema>;

const ACTION_STATUS = { completed: '已执行', not_performed: '未执行', unconfirmed: '结果未确认' };

function list(values: readonly string[]): string {
  return values.map((value) => `- ${value.replace(/\n/g, '\n  ')}`).join('\n');
}

function linkLabel(value: string): string {
  return value.replace(/[\\[\]]/g, '\\$&');
}

/** Deterministic Markdown, with no rewriting of quoted content or legacy prose. */
export function renderAgentReportMarkdown(input: AgentReportContent): string {
  const report = AgentReportContentSchema.parse(input);
  const sections = [`## 结论\n\n${report.conclusion}`];
  const add = (heading: string, body: string) => {
    if (body) sections.push(`## ${heading}\n\n${body}`);
  };
  add('观察与发现', list(report.observations));
  add('分析与推断', list(report.inferences));
  add(
    '操作与结果',
    list(
      report.actions.map((action) => `**${ACTION_STATUS[action.status]}**：${action.description}`),
    ),
  );
  add(
    '证据与来源',
    report.evidence
      .map((evidence) => {
        const label = evidence.url
          ? `[${linkLabel(evidence.label)}](<${evidence.url.replace(/[<>\s]/g, (value) => encodeURIComponent(value))}>)`
          : evidence.label;
        return `- ${label}${
          evidence.quote
            ? '\n\n' +
              evidence.quote
                .split('\n')
                .map((line) => `  > ${line}`)
                .join('\n')
            : ''
        }`;
      })
      .join('\n\n'),
  );
  add('未完成与待确认', list(report.unfinished));
  add('建议下一步', list(report.nextSteps));
  return sections.join('\n\n');
}
