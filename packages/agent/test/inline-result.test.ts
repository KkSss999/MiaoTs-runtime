import { createHash } from 'node:crypto';
import { describe, expect, it } from './vitest-compat';
import { InlineResultContentSchema } from '../src/foundation/contracts/agent/inline-result';
import {
  createInlineResult,
  insertInlineResults,
  verifyInlineResult,
} from '../src/results/inline-result';
import { buildPresentResult } from './fixtures/result-builders';
import { buildJevStudyResult } from './fixtures/jev-study-result';

export const studyRequest = {
  builder: 'jev-study',
  input: { studyId: 'synthetic-study' },
} as const;
const scope = { workspaceId: 'ws-1', sessionId: 's-1' };
const publish = () => buildPresentResult(studyRequest);

describe('inline result data contract and archived bytes', () => {
  it('rejects oversized row collections before producing per-row errors', () => {
    const rows = InlineResultContentSchema.shape.data.shape.rows;
    const result = rows.safeParse(Array(10_000).fill(null));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues).toHaveLength(1);
  });

  it('accepts legacy columns and preserves typed columns and their bounded null label', () => {
    const content = publish().content;
    expect(content.data.columns.find((column) => column.key === 'totalCostUsd')).toMatchObject({
      type: 'number',
      nullLabel: '未核实',
    });
    content.data.columns = [{ key: 'old', label: 'Legacy' }];
    expect(InlineResultContentSchema.parse(content).data.columns[0]).toEqual({
      key: 'old',
      label: 'Legacy',
    });
    expect(
      InlineResultContentSchema.safeParse({
        ...content,
        data: { ...content.data, columns: [{ key: 'x', label: 'x', nullLabel: 'x'.repeat(17) }] },
      }).success,
    ).toBe(false);
    expect(
      InlineResultContentSchema.safeParse({
        ...content,
        data: { ...content.data, columns: [{ key: 'x', label: 'x', type: 'html' }] },
      }).success,
    ).toBe(false);
  });

  it('archives the exact UTF-8 source bytes separately and detects changed content or source bytes', () => {
    const input = publish();
    input.sources.push({
      id: 'unicode',
      name: '记录.txt',
      mediaType: 'text/plain',
      content: '真实记录\n',
    });
    const saved = createInlineResult(input, scope, 7, 123);
    const source = saved.document.sources.find((source) => source.id === 'unicode')!;
    expect(source.bytes).toBe(Buffer.byteLength('真实记录\n'));
    expect(source.sha256).toBe(createHash('sha256').update('真实记录\n').digest('hex'));
    expect(JSON.stringify(saved.document)).not.toContain('真实记录');
    expect(verifyInlineResult(saved)).toEqual(saved);
    const tampered = structuredClone(saved);
    tampered.sourceContents.unicode = 'altered';
    expect(() => verifyInlineResult(tampered)).toThrow('INLINE_RESULT_INTEGRITY_FAILED');
    saved.document.content.data.rows[0]!.values.totalCostUsd = 0;
    expect(() => verifyInlineResult(saved)).toThrow('INLINE_RESULT_INTEGRITY_FAILED');
  });

  it.each([
    [
      'INLINE_RESULT_DUPLICATE_ID',
      (input: ReturnType<typeof publish>) => input.sources.push(input.sources[0]!),
    ],
    [
      'INLINE_RESULT_UNKNOWN_SOURCE',
      (input: ReturnType<typeof publish>) => {
        input.content.data.rows[0]!.sourceIds = ['missing'];
      },
    ],
    [
      'INLINE_RESULT_UNKNOWN_COLUMN',
      (input: ReturnType<typeof publish>) => {
        input.content.data.rows[0]!.values.missing = 1;
      },
    ],
    [
      'INLINE_RESULT_UNKNOWN_NODE',
      (input: ReturnType<typeof publish>) => {
        input.content.evidence.edges[0]!.to = 'missing';
      },
    ],
    [
      'INLINE_RESULT_INVALID_SOURCE_NAME',
      (input: ReturnType<typeof publish>) => {
        input.sources[0]!.name = '../manifest.json';
      },
    ],
    [
      'INLINE_RESULT_INVALID_SOURCE_NAME',
      (input: ReturnType<typeof publish>) => {
        input.sources[0]!.name = 'bad\x7fname';
      },
    ],
  ])('rejects %s', (code, alter) => {
    const input = publish();
    alter(input);
    expect(() => createInlineResult(input, scope, -1, 0)).toThrow(code);
  });

  it('rejects malformed JSON, oversized requests and more than 1000 rows', () => {
    const input = publish();
    input.sources[0]!.content = '{';
    expect(() => createInlineResult(input, scope, -1, 0)).toThrow();
    input.sources = Array.from({ length: 6 }, (_, i) => ({
      id: `s${i}`,
      name: `s${i}.txt`,
      mediaType: 'text/plain',
      content: 'x'.repeat(100_000),
    }));
    expect(() => createInlineResult(input, scope, -1, 0)).toThrow('INLINE_RESULT_TOO_LARGE');
    input.content.data.rows = Array.from({ length: 1001 }, (_, i) => ({
      id: `r${i}`,
      values: {},
      sourceIds: [],
    }));
    expect(InlineResultContentSchema.safeParse(input.content).success).toBe(false);
  });

  it('positions cards against original transcript indices rather than the compacted context', () => {
    const first = createInlineResult(publish(), scope, 10, 1);
    const second = createInlineResult({ ...publish(), key: 'second' }, scope, 10, 2);
    expect(
      insertInlineResults(
        [
          { role: 'user', text: 'old', transcriptStartIndex: 0 },
          { role: 'assistant', text: 'conclusion', transcriptStartIndex: 10 },
          { role: 'user', text: 'next', transcriptStartIndex: 11 },
        ],
        [second, first],
      ).map((message) => message.inlineResults?.[0]?.id ?? message.text),
    ).toEqual(['old', 'conclusion', first.document.id, second.document.id, 'next']);
  });
});

describe('host-owned Jev study builder', () => {
  it('derives all ten attempts and summaries, retains pilots and unknown total costs', () => {
    const result = publish();
    expect(result.content.data.rows).toHaveLength(13);
    expect(result.content.data.rows[0]!.values).toMatchObject({
      successes: 5,
      attempts: 5,
      medianMs: 130,
      totalCostUsd: null,
    });
    expect(result.content.data.rows[1]!.values).toMatchObject({
      successes: 5,
      attempts: 5,
      medianMs: 180,
      totalCostUsd: null,
    });
    expect(result.content.data.rows.at(-1)!.values).toMatchObject({
      modelCalls: 5,
      unpricedCalls: 3,
      totalCostUsd: null,
    });
    expect(result.content.overview.limitations.join(' ')).toContain('不能得出总成本下降结论');
  });

  it('does not accept model-written numbers, source bytes, paths, scope, prose, or unknown studies', () => {
    for (const input of [
      { ...studyRequest, content: {} },
      { ...studyRequest, summary: 'cost is zero' },
      { ...studyRequest, input: { ...studyRequest.input, totalCostUsd: 0 } },
      { ...studyRequest, input: { path: '/etc/passwd' } },
      { ...studyRequest, sessionId: 'other' },
      { ...studyRequest, input: { studyId: 'unknown' } },
    ])
      expect(() => buildPresentResult(input)).toThrow();
  });

  it('rejects a mismatched ledger instead of filling plausible numbers', () => {
    const sources = publish().sources;
    const files = {
      manifest: sources[0]!.content,
      analysis: sources[1]!.content,
      usage: sources[2]!.content,
    };
    const usage = JSON.parse(files.usage);
    usage.formal.calls++;
    expect(() => buildJevStudyResult({ ...files, usage: JSON.stringify(usage) })).toThrow(
      'JEV_STUDY_COST_MISMATCH',
    );
    const analysis = JSON.parse(files.analysis);
    analysis.attempts[0].knownUsdSubtotal = '0.000000001';
    expect(() => buildJevStudyResult({ ...files, analysis: JSON.stringify(analysis) })).toThrow(
      'JEV_STUDY_COST_MISMATCH',
    );
    analysis.attempts[1] = analysis.attempts[0];
    expect(() => buildJevStudyResult({ ...files, analysis: JSON.stringify(analysis) })).toThrow(
      'JEV_STUDY_DUPLICATE_OR_MISSING_PAIR',
    );
  });

  it('requires the archived delivery audit rather than trusting success flags alone', () => {
    const sources = publish().sources;
    const files = {
      manifest: sources[0]!.content,
      analysis: sources[1]!.content,
      usage: sources[2]!.content,
    };
    const analysis = JSON.parse(files.analysis);
    analysis.artifactAudit.checks.exactOraclePairsMatch = false;
    expect(() => buildJevStudyResult({ ...files, analysis: JSON.stringify(analysis) })).toThrow(
      'JEV_STUDY_AUDIT_INCOMPLETE',
    );
    analysis.artifactAudit.checks.exactOraclePairsMatch = true;
    analysis.artifactAudit.finalDeliveries = 9;
    expect(() => buildJevStudyResult({ ...files, analysis: JSON.stringify(analysis) })).toThrow(
      'JEV_STUDY_AUDIT_INCOMPLETE',
    );
  });
});
