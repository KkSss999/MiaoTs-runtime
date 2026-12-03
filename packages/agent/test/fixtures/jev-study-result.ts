import { z } from 'zod';
import {
  type InlineResultPublish,
  type InlineResultContent,
} from '../../src/foundation/contracts/agent/inline-result';

const Count = z.number().int().nonnegative().safe();
const Fee = z
  .string()
  .regex(/^\d+(?:\.\d{1,9})?$/)
  .nullable();
const Cost = z.object({
  calls: Count,
  knownFeeCalls: Count,
  unpricedCalls: Count,
  knownUsdSubtotal: Fee,
  costComplete: z.boolean(),
});
const Manifest = z.object({
  schemaVersion: z.literal(1),
  studyId: z.string(),
  buildHash: z.string().regex(/^[a-f0-9]{64}$/),
  promptHash: z.string().regex(/^[a-f0-9]{64}$/),
  primaryModel: z.string(),
  jevAlias: z.literal('fixture/comparison'),
  resolvedJevModel: z.string(),
  pairs: z.literal(5),
  originalInputs: z.array(
    z.object({ name: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
  ),
  projection: z.string(),
});
const Analysis = z.object({
  attempts: z
    .array(
      z.object({
        pair: z.number().int().min(1).max(5),
        arm: z.enum(['jev', 'chat']),
        success: z.boolean(),
        elapsedMs: Count,
        actualCount: Count,
        platformDeclaredCount: Count,
        modelCalls: Count,
        knownFeeCalls: Count,
        unpricedCalls: Count,
        knownUsdSubtotal: Fee,
      }),
    )
    .length(10),
  artifactAudit: z.object({
    finalDeliveries: Count,
    checks: z.object({
      sameSessionRun: z.boolean(),
      receiptHashMatches: z.boolean(),
      copiedBytesMatch: z.boolean(),
      artifactMatchesReceiptProducts: z.boolean(),
      exactOraclePairsMatch: z.boolean(),
      normalizedOraclePairsMatch: z.boolean(),
    }),
  }),
});
const Ledger = z.object({
  formal: Cost,
  pilots: Cost,
  combined: Cost,
  pilotAttempts: Count,
  pilotCancelledCalls: Count,
  costBoundary: z.string(),
});
const feeUnits = (value: string | null) => {
  const [whole, decimals = ''] = (value ?? '0').split('.');
  return BigInt(whole!) * 1_000_000_000n + BigInt(decimals.padEnd(9, '0'));
};
const feeText = (units: bigint) =>
  `${units / 1_000_000_000n}.${String(units % 1_000_000_000n).padStart(9, '0')}`;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/** Builds a deterministic, privacy-reduced report from frozen experiment evidence. No model call. */
export function buildJevStudyResult(files: {
  manifest: string;
  analysis: string;
  usage: string;
}): InlineResultPublish {
  const manifest = Manifest.parse(JSON.parse(files.manifest));
  const analysis = Analysis.parse(JSON.parse(files.analysis));
  const ledger = Ledger.parse(JSON.parse(files.usage));
  const attempts = analysis.attempts;
  if (new Set(attempts.map((row) => `${row.pair}-${row.arm}`)).size !== 10)
    throw new Error('JEV_STUDY_DUPLICATE_OR_MISSING_PAIR');
  if (
    analysis.artifactAudit.finalDeliveries !== attempts.length ||
    Object.values(analysis.artifactAudit.checks).some((passed) => !passed)
  )
    throw new Error('JEV_STUDY_AUDIT_INCOMPLETE');
  const sum = (key: 'modelCalls' | 'knownFeeCalls' | 'unpricedCalls') =>
    attempts.reduce((n, row) => n + row[key], 0);
  const fees = attempts.reduce((n, row) => n + feeUnits(row.knownUsdSubtotal), 0n);
  for (const row of [
    ...attempts.map((row) => ({
      ...row,
      calls: row.modelCalls,
      costComplete: row.unpricedCalls === 0,
    })),
    ledger.formal,
    ledger.pilots,
    ledger.combined,
  ]) {
    if (
      row.calls !== row.knownFeeCalls + row.unpricedCalls ||
      (row.knownFeeCalls === 0) !== (row.knownUsdSubtotal === null) ||
      row.costComplete !== (row.unpricedCalls === 0)
    )
      throw new Error('JEV_STUDY_COST_MISMATCH');
  }
  if (
    sum('modelCalls') !== ledger.formal.calls ||
    sum('knownFeeCalls') !== ledger.formal.knownFeeCalls ||
    sum('unpricedCalls') !== ledger.formal.unpricedCalls ||
    fees !== feeUnits(ledger.formal.knownUsdSubtotal) ||
    ledger.combined.calls !== ledger.formal.calls + ledger.pilots.calls ||
    ledger.combined.unpricedCalls !== ledger.formal.unpricedCalls + ledger.pilots.unpricedCalls ||
    ledger.combined.knownFeeCalls !== ledger.formal.knownFeeCalls + ledger.pilots.knownFeeCalls ||
    feeUnits(ledger.combined.knownUsdSubtotal) !== fees + feeUnits(ledger.pilots.knownUsdSubtotal)
  )
    throw new Error('JEV_STUDY_COST_MISMATCH');
  const rows: InlineResultContent['data']['rows'] = [];
  const summaries = (['jev', 'chat'] as const).map((arm) => {
    const group = attempts.filter((row) => row.arm === arm);
    const successes = group.filter((row) => row.success).length;
    const mean = group.reduce((n, row) => n + row.elapsedMs, 0) / group.length;
    const med = median(group.map((row) => row.elapsedMs));
    const unknown = group.reduce((n, row) => n + row.unpricedCalls, 0);
    const known = group.reduce((n, row) => n + row.knownFeeCalls, 0);
    const subtotal = known
      ? feeText(group.reduce((n, row) => n + feeUnits(row.knownUsdSubtotal), 0n))
      : null;
    rows.push({
      id: `summary-${arm}`,
      values: {
        scope: 'formal_summary',
        arm,
        pair: null,
        successes,
        attempts: group.length,
        elapsedMs: null,
        meanMs: mean,
        medianMs: med,
        modelCalls: group.reduce((n, row) => n + row.modelCalls, 0),
        knownUsdSubtotal: subtotal,
        unpricedCalls: unknown,
        totalCostUsd: unknown ? null : subtotal,
      },
      sourceIds: ['analysis', 'usage'],
    });
    return { arm, successes, mean, median: med };
  });
  for (const row of attempts)
    rows.push({
      id: `pair-${row.pair}-${row.arm}`,
      values: {
        scope: 'formal_attempt',
        arm: row.arm,
        pair: row.pair,
        successes: Number(row.success),
        attempts: 1,
        elapsedMs: row.elapsedMs,
        meanMs: null,
        medianMs: null,
        modelCalls: row.modelCalls,
        knownUsdSubtotal: row.knownUsdSubtotal,
        unpricedCalls: row.unpricedCalls,
        totalCostUsd: row.unpricedCalls ? null : row.knownUsdSubtotal,
      },
      sourceIds: ['analysis', 'usage'],
    });
  rows.push({
    id: 'pilots',
    values: {
      scope: 'excluded_pilots',
      arm: null,
      pair: null,
      successes: null,
      attempts: ledger.pilotAttempts,
      elapsedMs: null,
      meanMs: null,
      medianMs: null,
      modelCalls: ledger.pilots.calls,
      knownUsdSubtotal: ledger.pilots.knownUsdSubtotal,
      unpricedCalls: ledger.pilots.unpricedCalls,
      totalCostUsd: ledger.pilots.costComplete ? ledger.pilots.knownUsdSubtotal : null,
    },
    sourceIds: ['usage'],
  });
  const [on, off] = summaries;
  return {
    key: manifest.studyId,
    content: {
      title: '合成对照实验（测试数据）',
      overview: {
        summary: `同代码 5 组对照：Jev 开启 ${on!.successes}/5，关闭 ${off!.successes}/5。中位耗时 ${on!.median / 1000}s / ${off!.median / 1000}s，平均耗时 ${on!.mean / 1000}s / ${off!.mean / 1000}s。小样本结果，尚不能证明稳定提速。`,
        definitions: [
          {
            term: '成功率',
            description:
              '全部正式尝试为分母；商品数、SKU 与名称配对、平台声明数及交付完整性均核对通过才算成功。',
          },
          {
            term: '耗时',
            description:
              '记录的任务完成耗时，单位毫秒；包括长尾尝试，不含独立验收时间。汇总均值与中位数基于全部正式尝试。',
          },
          {
            term: '费用',
            description:
              'knownUsdSubtotal 仅为已知供应商 USD 费用小计；totalCostUsd 为 null 表示未核清，不代表零。USD 不与人民币账户余额变动相加。',
          },
          {
            term: '统计范围',
            description:
              'formal_summary 为两组汇总，formal_attempt 为 10 次明细，excluded_pilots 为中断试验成本；汇总行不可与明细重复相加。',
          },
        ],
        assumptions: [
          `相同构建 ${manifest.buildHash}，主模型 ${manifest.primaryModel}，Jev 请求 ${manifest.jevAlias}，实际响应 ${manifest.resolvedJevModel}。`,
          '逐组交替顺序，复用浏览器登录态；每次使用新会话和绑定缓存。',
        ],
        limitations: [
          '只有一个任务、5 组对照；浏览器与供应商共享缓存，不能外推总体成功率或稳定性能。',
          `正式实验仍有 ${ledger.formal.unpricedCalls} 次调用未计价；中断试验另有 ${ledger.pilots.unpricedCalls} 次。不能得出总成本下降结论。`,
          '首组 Jev 长尾保留在耗时中。中断试验不计入正式成功率，费用保留；未独立验收的中断试验不标为成功。',
          '证据文件为原实验的脱敏统计投影，哈希用于验证这些投影的字节完整性；不表示重新执行了实验或独立证明语义正确。',
        ],
      },
      data: {
        columns: [
          { key: 'scope', label: '统计范围' },
          { key: 'arm', label: 'Jev 模式' },
          { key: 'pair', type: 'number', label: '组次' },
          { key: 'successes', type: 'number', label: '成功次数' },
          { key: 'attempts', type: 'number', label: '尝试次数' },
          { key: 'elapsedMs', type: 'number', label: '任务耗时', unit: 'ms' },
          { key: 'meanMs', type: 'number', label: '平均耗时', unit: 'ms' },
          { key: 'medianMs', type: 'number', label: '中位耗时', unit: 'ms' },
          { key: 'modelCalls', type: 'number', label: '模型调用数' },
          { key: 'knownUsdSubtotal', type: 'number', label: '已知费用小计', unit: 'USD' },
          { key: 'unpricedCalls', type: 'number', label: '未计价调用数' },
          {
            key: 'totalCostUsd',
            type: 'number',
            nullLabel: '未核实',
            label: '完整费用',
            unit: 'USD',
          },
        ],
        rows,
      },
      evidence: {
        nodes: [
          {
            id: 'setup',
            kind: 'observation',
            label: '同代码与模型配置；原始输入文件 SHA256',
            sourceIds: ['manifest'],
          },
          {
            id: 'attempts',
            kind: 'observation',
            label: '5 组、10 次正式尝试及独立交付验收记录的统计投影',
            sourceIds: ['analysis'],
          },
          {
            id: 'stats',
            kind: 'calculation',
            label: '按组重算成功率、全部尝试的均值和中位数',
            sourceIds: ['analysis'],
          },
          {
            id: 'costs',
            kind: 'calculation',
            label: '正式与中断试验分别核对调用数、已知费用和未知费用',
            sourceIds: ['analysis', 'usage'],
          },
          {
            id: 'conclusion',
            kind: 'interpretation',
            label: '本次成功率相同，中位耗时下降，但长尾使均值上升；稳定提速未得到证明',
            sourceIds: ['analysis'],
          },
          {
            id: 'limits',
            kind: 'limitation',
            label: '小样本、共享缓存、未计价调用；不推断总体提升或总成本节省',
            sourceIds: ['manifest', 'usage'],
          },
        ],
        edges: [
          { from: 'setup', to: 'attempts' },
          { from: 'attempts', to: 'stats' },
          { from: 'attempts', to: 'costs' },
          { from: 'stats', to: 'conclusion' },
          { from: 'costs', to: 'limits' },
          { from: 'limits', to: 'conclusion' },
        ],
      },
    },
    sources: [
      {
        id: 'manifest',
        name: 'manifest.json',
        mediaType: 'application/json',
        content: files.manifest,
      },
      {
        id: 'analysis',
        name: 'validated-analysis.json',
        mediaType: 'application/json',
        content: files.analysis,
      },
      {
        id: 'usage',
        name: 'usage-ledger.json',
        mediaType: 'application/json',
        content: files.usage,
      },
    ],
  };
}
