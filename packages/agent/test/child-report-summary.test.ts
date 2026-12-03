import { describe, expect, it } from './vitest-compat';
import { temporaryReportSummary } from '../src/runtime/agent-runtime';

/**
 * A stopped child used to hand its parent `summary: ""`, because `cancelTask` keeps the result the
 * task had and a task stopped before delivering one has none. That reads like a lost report.
 */
describe('the conclusion a parent reads', () => {
  it('keeps a delivered result as written', () => {
    expect(temporaryReportSummary({ result: 'Collected 3 rows.', status: 'succeeded' })).toBe(
      'Collected 3 rows.',
    );
  });

  it('says a stopped child delivered nothing instead of returning a blank', () => {
    const summary = temporaryReportSummary({ result: '', status: 'cancelled' });
    expect(summary).toBe('The child work was stopped before it delivered a final report.');
    expect(summary.trim()).not.toBe('');
  });

  it('does not call an ordinary empty finish a stop', () => {
    expect(temporaryReportSummary({ result: '', status: 'failed' })).toBe(
      'The child work ended without delivering a final report.',
    );
  });
});
