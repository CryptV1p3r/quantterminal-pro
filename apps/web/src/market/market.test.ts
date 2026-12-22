import type { FundamentalRow, MacroEvent, NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { groupSeries } from '../data/loadBars.ts';
import { eventMarkers, shortLabel, surprise } from './calendar.ts';
import { changeColor, changeRange } from './colors.ts';
import { statement, valuation } from './fundamentals.ts';
import { DAY_MS, lakeSnapshot } from './snapshot.ts';
import { PALETTE } from '../ui/palette.ts';

const T0 = Date.UTC(2026, 11, 1);
const HOUR = 3_600_000;

function bars(symbol: string, timeframe: string, step: number, closes: number[], quote = 10): NormalizedBar[] {
  return closes.map((close, i) => ({
    symbol,
    venue: 'binance',
    asset_class: 'CRYPTO',
    timeframe,
    ts_open: T0 + i * step,
    open: i === 0 ? close - 1 : (closes[i - 1] ?? close),
    high: close + 1,
    low: close - 2,
    close,
    volume: 2,
    quote_volume: quote,
    trades_count: 1,
  }));
}

describe('lakeSnapshot', () => {
  it('measures the trailing day from the finest series', () => {
    // 30 hourly bars: the window starts at the close of bar 5 (closes at T0 + 6h; the end is T0 + 30h).
    const hourly = bars('BTCUSDT', '1h', HOUR, Array.from({ length: 30 }, (_, i) => 100 + i));
    const daily = bars('BTCUSDT', '1d', DAY_MS, [100, 129]);
    const short = bars('ETHUSDT', '1h', HOUR, [50, 55, 60], 5);
    const { rows, windowMs } = lakeSnapshot(groupSeries([...hourly, ...daily, ...short]));
    expect(windowMs).toBe(DAY_MS);
    expect(rows.map((r) => [r.symbol, r.sector, r.industry])).toEqual([
      ['BTCUSDT@binance', 'CRYPTO', 'binance'],
      ['ETHUSDT@binance', 'CRYPTO', 'binance'],
    ]);
    const [btc, eth] = rows;
    expect(btc?.change_pct).toBeCloseTo(129 / 105 - 1, 12);
    expect(btc?.weight).toBe(24 * 10);
    expect(btc?.as_of).toBe(T0 + 30 * HOUR);
    // Shorter than a day: from the first open.
    expect(eth?.change_pct).toBeCloseTo(60 / 49 - 1, 12);
    expect(eth?.weight).toBe(15);
  });

  it('reports the span covered when every series is shorter than the window', () => {
    const { windowMs } = lakeSnapshot(groupSeries(bars('X', '1m', 60_000, [1, 2, 3])));
    expect(windowMs).toBe(3 * 60_000);
    expect(lakeSnapshot([]).rows).toEqual([]);
  });
});

describe('colors', () => {
  it('maps changes onto a diverging scale', () => {
    expect(changeColor(0, 0.02)).toBe('rgb(44, 47, 52)');
    expect(changeColor(0.05, 0.02)).toBe('rgb(47, 185, 138)');
    expect(changeColor(-0.02, 0.02)).toBe('rgb(238, 93, 108)');
    expect(changeColor(null, 0.02)).toBe('rgb(44, 47, 52)');
    expect(changeColor(0.01, 0.02)).toBe('rgb(46, 116, 95)');
  });

  it('scales to the 90th percentile of absolute changes', () => {
    const changes = Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? 1 : -1) * (i + 1) * 0.01);
    expect(changeRange(changes)).toBeCloseTo(0.1, 12);
    expect(changeRange([0.001, null])).toBe(0.005);
  });
});

const f = (metric: string, period: 'FY' | 'Q', end: string, value: number, unit = 'USD'): FundamentalRow => ({
  symbol: 'ACME',
  cik: '0000000001',
  metric,
  fiscal_year: Number(end.slice(0, 4)),
  fiscal_period: period,
  period_end: end,
  value,
  unit,
  form: period === 'FY' ? '10-K' : '10-Q',
  filed: null,
  source: 'test',
});

describe('fundamentals', () => {
  const rows: FundamentalRow[] = [
    f('revenue', 'FY', '2024-12-31', 1000),
    f('revenue', 'FY', '2025-12-31', 1200),
    f('gross_profit', 'FY', '2025-12-31', 600),
    f('operating_income', 'FY', '2025-12-31', 300),
    f('net_income', 'FY', '2025-12-31', 240),
    f('net_income', 'FY', '2024-12-31', 200),
    f('equity', 'FY', '2025-12-31', 1600),
    f('long_term_debt', 'FY', '2025-12-31', 400),
    f('operating_cash_flow', 'FY', '2025-12-31', 350),
    f('capex', 'FY', '2025-12-31', 50),
    f('eps_diluted', 'FY', '2025-12-31', 2.4, 'USD/shares'),
    f('shares_outstanding', 'FY', '2026-02-10', 100, 'shares'),
    ...['2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31'].map((end, i) => f('eps_diluted', 'Q', end, 0.5 + i * 0.1, 'USD/shares')),
    ...['2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31'].map((end) => f('revenue', 'Q', end, 300)),
  ];

  it('builds annual columns newest first with derived rows', () => {
    const s = statement(rows, 'FY');
    expect(s.periods).toEqual([
      { end: '2025-12-31', fiscalYear: 2025 },
      { end: '2024-12-31', fiscalYear: 2024 },
    ]);
    const row = (metric: string) => s.rows.find((r) => r.metric === metric)?.values;
    expect(row('revenue')).toEqual([1200, 1000]);
    expect(row('net_income')).toEqual([240, 200]);
    expect(row('free_cash_flow')).toEqual([300, null]);
    expect(row('gross_margin')).toEqual([0.5, null]);
    expect(row('net_margin')?.[0]).toBeCloseTo(0.2, 12);
    expect(row('net_margin')?.[1]).toBeCloseTo(0.2, 12);
    expect(row('return_on_equity')).toEqual([0.15, null]);
    expect(row('debt_to_equity')).toEqual([0.25, null]);
    expect(s.rows.some((r) => r.metric === 'shares_outstanding')).toBe(false);
    expect(statement(rows, 'Q').periods.map((p) => p.end)).toEqual(['2025-12-31', '2025-09-30', '2025-06-30', '2025-03-31']);
  });

  it('values the company on trailing quarters, falling back to the fiscal year', () => {
    const v = valuation(rows, 50);
    expect(v.epsBasis).toBe('TTM');
    expect(v.eps).toBeCloseTo(0.5 + 0.6 + 0.7 + 0.8, 12);
    expect(v.priceToEarnings).toBeCloseTo(50 / 2.6, 12);
    expect(v.shares).toBe(100);
    expect(v.marketCap).toBe(5000);
    expect(v.revenue).toBe(1200);
    expect(v.priceToSales).toBeCloseTo(5000 / 1200, 12);
    const annualOnly = valuation(rows.filter((r) => r.fiscal_period === 'FY'), 48);
    expect(annualOnly.epsBasis).toBe('FY');
    expect(annualOnly.priceToEarnings).toBeCloseTo(20, 12);
    expect(valuation(rows, null).marketCap).toBeNull();
  });
});

describe('calendar', () => {
  const event = (id: string, importance: 1 | 2 | 3, actual: number | null, forecast: number | null, previous: number | null): MacroEvent => ({
    event_id: id,
    ts: T0 + importance * HOUR,
    country: 'US',
    name: id,
    importance,
    actual,
    forecast,
    previous,
    unit: null,
    source: 'test',
  });

  it('turns events into colored markers and measures surprises', () => {
    const events = [event('CPI', 3, 3.1, 3.0, 2.9), event('PMI', 2, 49, null, 50), event('Claims', 1, null, 220, 215)];
    expect(eventMarkers(events)).toEqual([
      { time: T0 + 3 * HOUR, position: 'aboveBar', shape: 'square', color: PALETTE.down, text: 'CPI' },
      { time: T0 + 2 * HOUR, position: 'aboveBar', shape: 'square', color: PALETTE.warn, text: 'PMI' },
      { time: T0 + HOUR, position: 'aboveBar', shape: 'square', color: PALETTE.muted, text: 'C' },
    ]);
    expect(surprise(events[0]!)).toBeCloseTo(0.1, 12);
    expect(['CPI YoY', 'Nonfarm payrolls (k)', 'FOMC rate decision', 'BoE bank rate', 'Initial jobless claims (k)'].map(shortLabel)).toEqual([
      'CPI',
      'NP',
      'FOMC',
      'BoE',
      'IJC',
    ]);
    expect(surprise(events[1]!)).toBe(-1);
    expect(surprise(events[2]!)).toBeNull();
  });
});
