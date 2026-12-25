import type { FundamentalRow } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { changeColor, changeRange } from './colors.ts';
import { statement, valuation } from './fundamentals.ts';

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
