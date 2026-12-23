import type { Trade } from '@quantterminal/quant-wasm/strategy';
import { describe, expect, it } from 'vitest';

import { YEARLY_DAYS, buyAndHold, byPeriod, coversYearly, drawdowns, excursions, returnBins, streaks, totals, tradeRows, tradesCsv } from './report.ts';

const DAY = 86_400_000;
/** One bar per close, a day apart, each opening at the close before it. */
const days = (from: string, closes: readonly number[], range = 1) =>
  closes.map((close, i) => {
    const open = closes[i - 1] ?? close;
    return { ts_open: Date.parse(from) + i * DAY, open, high: Math.max(open, close) + range, low: Math.min(open, close) - range, close };
  });
const trade = (over: Partial<Trade>): Trade => ({
  side: 'LONG', entry_index: 0, exit_index: 1, entry_ts: 0, exit_ts: DAY, entry_price: 100, exit_price: 100, qty: 1, fees: 0.5, pnl: 0, return_on_equity: 0, r_multiple: null, exit_reason: 'SIGNAL', ...over,
});

describe('the account of a backtest', () => {
  it('measures drawdown from the highest value so far, the starting capital included', () => {
    expect(drawdowns([90, 120, 60, 150], 100)).toEqual([90 / 100 - 1, 0, -0.5, 0]);
  });

  it('holds from the first open, and says nothing where prices are not above zero', () => {
    const bars = days('2026-01-01', [50, 75, 25]);
    expect(buyAndHold(bars, 1000)).toEqual([1000, 1500, 500]);
    expect(buyAndHold(days('2026-01-01', [10, -37]), 1000)).toBeNull();
    expect(buyAndHold([], 1000)).toBeNull();
  });

  it('gives figures per year only for bars that cover some of one', () => {
    const closes = Array.from({ length: YEARLY_DAYS + 1 }, () => 100);
    expect(coversYearly(days('2026-01-01', closes))).toBe(true);
    expect(coversYearly(days('2026-01-01', closes.slice(1)))).toBe(false);
    expect(coversYearly([])).toBe(false);
  });

  it('splits profit by calendar period, and the periods add up to the whole', () => {
    const bars = days('2026-01-30', [100, 110, 121, 99, 105]);
    const equity = [1000, 1100, 1050, 1200, 1300];
    const hold = buyAndHold(bars, 1000);
    const trades = [trade({ exit_ts: Date.parse('2026-01-31T12:00Z') }), trade({ exit_ts: Date.parse('2026-02-02') }), trade({ exit_ts: Date.parse('2026-02-03') })];
    const months = byPeriod(bars, equity, hold, trades, 1000, 'month');
    expect(months.map((m) => [m.label, m.pnl, m.trades])).toEqual([['Jan 2026', 100, 1], ['Feb 2026', 200, 2]]);
    expect(months[1]?.change).toBeCloseTo(200 / 1100, 12);
    expect(months.reduce((sum, m) => sum + (m.hold ?? 0), 0)).toBeCloseTo(50, 9);
    const [quarter, ...others] = byPeriod(bars, equity, null, [], 1000, 'quarter');
    expect(others).toEqual([]);
    expect(quarter).toMatchObject({ label: 'Q1 2026', pnl: 300, hold: null, trades: 0 });
    expect(quarter?.change).toBeCloseTo(0.3, 12);
    expect(byPeriod(days('2025-12-31', [100, 100]), [1010, 1020], null, [], 1000, 'year').map((y) => [y.label, y.pnl])).toEqual([['2025', 10], ['2026', 10]]);
  });
});

describe('the trades of a backtest', () => {
  const results = [5, -2, -3, 0, -1, 4, 6, 1].map((pnl, i) => trade({ pnl, return_on_equity: pnl / 100, side: i % 2 === 0 ? 'LONG' : 'SHORT', exit_index: i + 1 }));

  it('adds up wins and losses, and a trade that made nothing is neither', () => {
    const all = totals(results);
    expect(all).toMatchObject({ trades: 8, wins: 4, profit: 16, loss: -6, net: 10, fees: 4, best: 0.06, worst: -0.03 });
    expect(all.averageWin).toBeCloseTo(0.04, 12);
    expect(all.averageLoss).toBeCloseTo(-0.02, 12);
    expect(all.winBars).toBeCloseTo((1 + 6 + 7 + 8) / 4, 12);
    expect(totals([])).toMatchObject({ trades: 0, averageWin: null, best: null, winBars: null });
  });

  it('counts the longest runs', () => {
    expect(streaks(results)).toEqual({ wins: 3, losses: 2 });
    expect(streaks([])).toEqual({ wins: 0, losses: 0 });
  });

  it('puts every return in one bin and never mixes wins with losses', () => {
    const many = Array.from({ length: 500 }, (_, i) => trade({ return_on_equity: Math.sin(i) * 0.037 + (i === 7 ? 0.2 : 0) }));
    const bins = returnBins(many);
    expect(bins.length).toBeLessThanOrEqual(24);
    expect(bins.reduce((sum, b) => sum + b.count, 0)).toBe(500);
    expect(bins.every((b) => b.from >= -1e-12 || b.to <= 1e-12)).toBe(true);
    expect(bins.filter((b) => b.to <= 1e-12).reduce((sum, b) => sum + b.count, 0)).toBe(many.filter((t) => t.return_on_equity < 0).length);
    expect(returnBins([trade({})])).toEqual([{ from: 0, to: 0, count: 1 }]);
    expect(returnBins([])).toEqual([]);
  });

  it('follows how far a trade went for and against it, up to its exit and not past it', () => {
    const bars = days('2026-01-01', [100, 120, 90, 300], 0);
    const long = trade({ entry_index: 0, exit_index: 2, entry_price: 100, exit_price: 110 });
    expect(excursions(long, bars)).toEqual({ best: 0.2, worst: 0 });
    // The exit bar fell to 90, but a sale at 110 was out before that could count.
    expect(excursions({ ...long, exit_index: 3 }, bars)).toEqual({ best: 0.2, worst: -0.1 });
    const short = excursions({ ...long, side: 'SHORT', exit_index: 3 }, bars);
    expect([short.best, short.worst]).toEqual([0.1, -0.2]);
    expect(excursions(trade({ entry_index: 1, exit_index: 1, exit_price: 95 }), bars)).toEqual({ best: 0, worst: -0.05 });
  });

  it('lists the trades with a running total, on screen and as CSV', () => {
    const rows = tradeRows(results, []);
    expect(rows.map((r) => r.total)).toEqual([5, 3, 0, 0, -1, 3, 9, 10]);
    const csv = tradesCsv(rows).trimEnd().split('\n');
    expect(csv).toHaveLength(9);
    expect(csv[0]?.split(',')).toHaveLength(15);
    expect(csv[1]).toBe('1,LONG,1970-01-01T00:00:00.000Z,100,1970-01-02T00:00:00.000Z,100,1,SIGNAL,5,0.05,,0.5,0,0,5');
  });
});
