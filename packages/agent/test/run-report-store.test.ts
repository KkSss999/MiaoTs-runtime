import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from './vitest-compat';
import {
  AgentReportContentSchema,
  renderAgentReportMarkdown,
  type SqliteDatabase,
  type SqliteStatement,
} from '../src/foundation/contracts';
import { SqliteRunReportStore } from '../src/agents/sqlite-run-report-store';
import { reportBody } from '../src/harness/report-format';

const storageKey = Buffer.alloc(32, 7);

function openSqlite(): SqliteDatabase {
  const db = new DatabaseSync(':memory:');
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql): SqliteStatement => {
      const statement = db.prepare(sql);
      return {
        run: (...params: unknown[]) => {
          const result = statement.run(...(params as never[]));
          return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
        },
        get: (...params: unknown[]) => statement.get(...(params as never[])),
        all: (...params: unknown[]) => statement.all(...(params as never[])),
      };
    },
    close: () => db.close(),
  };
}

describe('SqliteRunReportStore', () => {
  it('adds encrypted structured report storage without rewriting legacy report text or schema ownership', () => {
    const db = openSqlite();
    const store = new SqliteRunReportStore(db, {
      storageKey,
      idFactory: () => 'structured-report',
    });
    db.exec('PRAGMA user_version = 73');
    const run = store.create({
      agentId: 'store-agent',
      workspaceId: 'workspace',
      task: '检查库存',
    });
    const reportContent = AgentReportContentSchema.parse({
      conclusion: 'PRIVATE structured conclusion',
      observations: ['【商品名称】原文'],
    });
    store.complete(run.runId, {
      summary: 'Ignored summary',
      detailedReport: 'Ignored layout',
      reportContent,
    });
    const raw = db
      .prepare('SELECT report_content FROM agent_runs WHERE run_id = ?')
      .get(run.runId) as { report_content: string };
    expect(raw.report_content).toMatch(/^enc:v1:/);
    expect(raw.report_content).not.toContain('PRIVATE');
    expect(new SqliteRunReportStore(db, { storageKey }).get(run.runId)).toMatchObject({
      reportContent,
      summary: reportContent.conclusion,
      detailedReport: renderAgentReportMarkdown(reportContent),
    });
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 73 });
    db.exec(
      "ALTER TABLE agent_runs DROP COLUMN report_content; DELETE FROM schema_migrations WHERE scope='run-reports'",
    );
    // Reopening the prior table layout is additive; its existing Markdown remains intact.
    const reopened = new SqliteRunReportStore(db, { storageKey });
    expect(reopened.get(run.runId)?.reportContent).toBeUndefined();
    expect(reopened.get(run.runId)?.detailedReport).toBe(renderAgentReportMarkdown(reportContent));
    db.close();
  });
  it('encrypts sensitive columns, migrates legacy plaintext, and rejects a wrong key without rewriting rows', () => {
    const db = openSqlite();
    const store = new SqliteRunReportStore(db, { storageKey, idFactory: () => 'run-private' });
    const run = store.create({ agentId: 'a', workspaceId: 'w', task: 'SECRET task text' });
    store.complete(run.runId, {
      summary: 'SECRET summary',
      detailedReport: 'SECRET detailed report',
      evidenceRefs: [
        {
          id: 'secret-evidence',
          kind: 'url',
          label: 'SECRET label',
          uri: 'https://example.test/private',
        },
      ],
    });
    const raw = db
      .prepare(
        'SELECT task, summary, detailed_report, evidence_refs FROM agent_runs WHERE run_id = ?',
      )
      .get(run.runId) as Record<string, string>;
    expect(JSON.stringify(raw)).not.toContain('SECRET');
    expect(store.get(run.runId)?.summary).toBe('SECRET summary');

    // Simulate a pre-encryption database row. Reopening upgrades it in place.
    db.prepare(
      'UPDATE agent_runs SET task = ?, summary = ?, detailed_report = ?, evidence_refs = ? WHERE run_id = ?',
    ).run('legacy task', 'legacy summary', 'legacy report', '[]', run.runId);
    db.exec("DELETE FROM schema_migrations WHERE scope='run-reports'");
    const migrated = new SqliteRunReportStore(db, { storageKey });
    expect(migrated.get(run.runId)).toMatchObject({
      task: 'legacy task',
      summary: 'legacy summary',
      detailedReport: 'legacy report',
    });
    const wrongKey = Buffer.alloc(32, 8);
    const beforeWrongKey = db
      .prepare('SELECT task, summary FROM agent_runs WHERE run_id = ?')
      .get(run.runId);
    expect(() => new SqliteRunReportStore(db, { storageKey: wrongKey })).toThrow();
    expect(
      db.prepare('SELECT task, summary FROM agent_runs WHERE run_id = ?').get(run.runId),
    ).toEqual(beforeWrongKey);
    db.close();
  });

  it('persists run identity, report, and evidence independently of the session id', () => {
    const db = openSqlite();
    let now = 10;
    const store = new SqliteRunReportStore(db, {
      storageKey,
      now: () => now++,
      idFactory: () => 'run-1',
    });
    const run = store.create({
      agentId: 'agent-1',
      workspaceId: 'workspace-1',
      requestedByAgentId: 'manager-1',
      sessionId: 'session-1',
      task: 'Collect the current pricing',
    });

    expect(run).toMatchObject({
      runId: 'run-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      status: 'queued',
    });
    expect(store.start(run.runId)?.status).toBe('running');
    const evidenceRefs = [
      { id: 'e-1', kind: 'url' as const, label: 'Product page', uri: 'https://example.test/p/1' },
    ];
    const completed = store.complete(run.runId, {
      summary: 'Found the listed price.',
      detailedReport:
        'The product page lists the price as $12. Evidence captured at the source URL.',
      evidenceRefs,
    });

    expect(completed).toMatchObject({
      runId: 'run-1',
      status: 'succeeded',
      summary: 'Found the listed price.',
      detailedReport: expect.stringContaining('$12'),
      evidenceRefs,
      needsReview: false,
    });
    expect(store.get('session-1')).toBeUndefined();
    expect(store.list({ workspaceId: 'workspace-1', agentId: 'agent-1' })).toHaveLength(1);
    expect(store.list({ workspaceId: 'other-workspace' })).toEqual([]);
    db.close();
  });

  it('keeps the first terminal report when completion is repeated or races with cancellation', () => {
    const db = openSqlite();
    let nextId = 0;
    const store = new SqliteRunReportStore(db, {
      storageKey,
      idFactory: () => `run-${++nextId}`,
    });
    const first = store.create({ agentId: 'a1', workspaceId: 'w1', task: 'first' });
    const done = store.complete(first.runId, {
      summary: 'Original result',
      detailedReport: 'Original details',
      evidenceRefs: [{ id: 'one', kind: 'event', label: 'Original evidence' }],
    });
    expect(
      store.complete(first.runId, {
        summary: 'Replacement result',
        detailedReport: 'Replacement details',
      }),
    ).toEqual(done);
    expect(store.cancel(first.runId)).toEqual(done);

    const second = store.create({ agentId: 'a1', workspaceId: 'w1', task: 'second' });
    expect(store.cancel(second.runId)?.status).toBe('cancelled');
    expect(
      store.complete(second.runId, {
        summary: 'Late success',
        detailedReport: 'This must not overwrite cancellation.',
      })?.status,
    ).toBe('cancelled');
    expect(store.list({ status: ['succeeded', 'cancelled'] })).toHaveLength(2);
    db.close();
  });

  it('recovers every nonterminal run to failed and needs review after restart', () => {
    const db = openSqlite();
    let nextId = 0;
    const options = { storageKey, idFactory: () => `run-${++nextId}`, now: () => 200 };
    const initial = new SqliteRunReportStore(db, options);
    const queued = initial.create({ agentId: 'a', workspaceId: 'w', task: 'queued' });
    const running = initial.create({ agentId: 'a', workspaceId: 'w', task: 'running' });
    initial.start(running.runId);
    const waiting = initial.create({ agentId: 'a', workspaceId: 'w', task: 'waiting' });
    initial.waitForUser(waiting.runId);
    const succeeded = initial.create({ agentId: 'a', workspaceId: 'w', task: 'done' });
    initial.complete(succeeded.runId, { summary: 'Done', detailedReport: 'Confirmed.' });

    const restarted = new SqliteRunReportStore(db, { storageKey, now: () => 300 });
    for (const runId of [queued.runId, running.runId, waiting.runId]) {
      expect(restarted.get(runId)).toMatchObject({
        status: 'failed',
        completedAt: 300,
        needsReview: true,
        failureCode: 'interrupted',
      });
    }
    expect(restarted.get(succeeded.runId)).toMatchObject({
      status: 'succeeded',
      needsReview: false,
    });
    expect(restarted.recoverNonterminalRuns()).toBe(0);
    db.close();
  });

  it('supports waiting for user, resuming, failure, and bounded list pagination', () => {
    const db = openSqlite();
    let nextId = 0;
    let now = 1;
    const store = new SqliteRunReportStore(db, {
      storageKey,
      idFactory: () => `run-${++nextId}`,
      now: () => now++,
    });
    const waiting = store.create({ agentId: 'a', workspaceId: 'w', task: 'approval' });
    expect(store.waitForUser(waiting.runId)?.status).toBe('waiting_for_user');
    expect(store.resume(waiting.runId)?.status).toBe('running');
    expect(
      store.fail(waiting.runId, {
        summary: 'Could not continue',
        detailedReport: 'The requested approval was not provided.',
        failureCode: 'approval_timeout',
        failureMessage: 'Approval expired',
      }),
    ).toMatchObject({ status: 'failed', failureCode: 'approval_timeout', needsReview: false });

    store.create({ agentId: 'a', workspaceId: 'w', task: 'second' });
    store.create({ agentId: 'b', workspaceId: 'w', task: 'third' });
    expect(store.list({ workspaceId: 'w', limit: 1 })).toHaveLength(1);
    expect(store.list({ workspaceId: 'w', agentId: 'a', offset: 1 })).toHaveLength(1);
    expect(store.list({ status: [] })).toEqual([]);
    db.close();
  });
});

it('stores host progress encrypted, clears steps when waiting, and prevents terminal updates', () => {
  const db = openSqlite();
  const store = new SqliteRunReportStore(db, { storageKey });
  const run = store.create({ agentId: 'a', workspaceId: 'w', task: 'test' });
  expect(run.progress).toEqual({ stage: '排队中' });
  store.start(run.runId);
  expect(
    store.setProgress(run.runId, { stage: '执行固定流程', step: { index: 2, total: 3 } })?.progress,
  ).toEqual({ stage: '执行固定流程', step: { index: 2, total: 3 } });
  const raw = db
    .prepare('SELECT progress_json FROM agent_runs WHERE run_id = ?')
    .get(run.runId) as { progress_json: string };
  expect(raw.progress_json).not.toContain('执行固定流程');
  expect(() =>
    store.setProgress(run.runId, { stage: 'bad', step: { index: 4, total: 3 } }),
  ).toThrow();
  expect(store.waitForUser(run.runId)?.progress).toEqual({ stage: '等待用户' });
  expect(store.resume(run.runId)?.progress).toEqual({ stage: '执行中' });
  store.complete(run.runId, { summary: 'done', detailedReport: 'done' });
  expect(store.setProgress(run.runId, { stage: 'late' })?.progress).toBeUndefined();
  db.close();
});

const content = AgentReportContentSchema.parse({
  conclusion: '现有备货时间为 **4 天**，保存结果未测试。',
  observations: ['已读取现有字段值 `4`。'],
  inferences: ['仅凭现有值，不能确认字段上限。'],
  actions: [{ description: '修改备货时间', status: 'not_performed' }],
  evidence: [
    {
      label: '商品页面',
      url: 'https://example.test/product?sku=A',
      quote: '【品牌】原始名称\n显示值：4',
    },
  ],
  unfinished: ['未验证保存行为。'],
  nextSteps: ['需要修改时，先向 Owner 提问。'],
});

it('generates headings and separates observations, inference and action outcomes without rewriting quotes', () => {
  const markdown = renderAgentReportMarkdown(content);
  expect(markdown).toContain('## 结论\n\n现有备货时间');
  expect(markdown).toContain('## 观察与发现');
  expect(markdown).toContain('## 分析与推断');
  expect(markdown).toContain('**未执行**：修改备货时间');
  expect(markdown).toContain('[商品页面](<https://example.test/product?sku=A>)');
  expect(markdown).toContain('> 【品牌】原始名称');
  expect(
    renderAgentReportMarkdown(AgentReportContentSchema.parse({ conclusion: '只读检查结束。' })),
  ).toBe('## 结论\n\n只读检查结束。');
});

it('rejects unsupported versions, invalid action outcomes and model-authored host metadata', () => {
  for (const invalid of [
    { ...content, formatVersion: 2 },
    { ...content, sourceName: 'fake sender' },
    { ...content, timestamp: 1 },
    { ...content, actions: [{ description: '计划修改', status: 'planned_and_done' }] },
    { ...content, evidence: [{ label: '页面', url: 'javascript:alert(1)' }] },
  ])
    expect(AgentReportContentSchema.safeParse(invalid).success).toBe(false);
});

it('preserves legacy Markdown and bracketed quotations exactly', () => {
  const legacy = '【只读确认：未修改】\n\n## 证据\n【商品名称】原文。';
  expect(reportBody(undefined, legacy)).toEqual({ markdown: legacy });
  expect(reportBody(undefined, '\n    value = "【原文】"\n')).toEqual({
    markdown: '\n    value = "【原文】"\n',
  });
  expect(() => reportBody(undefined, undefined)).toThrow(/needs reportContent/);
});
