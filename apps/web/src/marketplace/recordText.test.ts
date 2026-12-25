import { describe, expect, it } from 'vitest';

import type { PaperRecord, TrackRecordPayload } from './api.ts';
import { paperText, recordPeriod, recordText } from './recordText.ts';

const metrics = { points: 5, start_ts: Date.UTC(2026, 10, 1), end_ts: Date.UTC(2026, 10, 6), total_return: 0.152, cagr: 4.1, sharpe: 3.21, sortino: 5.5, max_drawdown: 0.02 };
const record = (change: object = {}) =>
  ({ window: 'allTime', currency: 'USD', flows_adjusted: true, first_equity: 1000, last_equity: 2150, net_pnl: 150, first_ts: metrics.start_ts, last_ts: metrics.end_ts, points: 5, metrics, ...change }) as TrackRecordPayload;
const balances = { flows_adjusted: false, metrics: null, net_pnl: null };

describe('the line of a track record', () => {
  it('gives the performance of a source that reports its P&L', () => {
    expect(recordText(record())).toBe('return 15.2 % · Sharpe 3.21 · max DD 2.0 %');
    expect(recordText(record(), true)).toBe('return 15.2 % · CAGR 410.0 % · Sharpe 3.21 · Sortino 5.50 · max DD 2.0 % · net 150.00 USD (deposits and withdrawals excluded)');
  });

  it('gives only the balances of a source where a deposit looks like a profit', () => {
    const text = 'balance 1000.00 → 2150.00 USD, no return: this source does not tell deposits from profit';
    expect(recordText(record(balances))).toBe(text);
    expect(recordText(record(balances), true)).toBe(text);
    expect(recordText(record({ ...balances, currency: 'BTC', first_equity: 0.5, last_equity: 0.6 }))).toContain('0.500000 → 0.600000 BTC');
  });

  it('gives no performance for a record signed when balances were still measured', () => {
    expect(recordText(record({ flows_adjusted: false }))).toMatch(/^balance .* no return/);
  });

  it('gives the period, also of a record that has it in its metrics only', () => {
    const text = '2026-11-01 00:00 → 2026-11-06 00:00 (5 points, allTime)';
    expect(recordPeriod(record(balances))).toBe(text);
    expect(recordPeriod(record({ first_ts: undefined, last_ts: undefined, points: undefined }))).toBe(text);
  });
});

describe('the line of a paper record', () => {
  const paper = (change: object = {}) =>
    ({ trades: 2, open: 0, left_out: 0, net_pnl: 30, total_return: -0.16, max_drawdown: 0.2, days: 77, track_record: null, ...change }) as PaperRecord;

  it('gives the return on the amounts traded beside the net result', () => {
    expect(paperText(paper())).toBe('2 trades signalled by the strategy over 77.0 days, net 30.00 · return -16.0 % on the amounts traded · max DD 20.0 %');
    expect(paperText(paper({ trades: 1 }))).toMatch(/^1 trade signalled/);
  });

  it('says what is still open and what the strategy did not signal', () => {
    expect(paperText(paper({ open: 1, left_out: 3 }))).toMatch(/· 1 still open · 3 other orders left out$/);
    expect(paperText(paper({ left_out: 1 }))).toMatch(/· 1 other order left out$/);
  });
});
