/**
 * Company fundamentals as a statement table: reported metrics by fiscal period (columns newest
 * first), ratios derived from them, and valuation at a price.
 */

import type { FundamentalRow } from '@quantterminal/sdk';

export const METRIC_LABELS: Record<string, string> = {
  revenue: 'Revenue',
  gross_profit: 'Gross profit',
  operating_income: 'Operating income',
  net_income: 'Net income',
  eps_diluted: 'EPS (diluted)',
  total_assets: 'Total assets',
  total_liabilities: 'Total liabilities',
  equity: "Shareholders' equity",
  cash: 'Cash and equivalents',
  long_term_debt: 'Long-term debt',
  operating_cash_flow: 'Operating cash flow',
  capex: 'Capital expenditure',
};

/** Flow metrics (summed over periods for trailing twelve months); the rest are balances. */
const FLOWS = new Set(['revenue', 'gross_profit', 'operating_income', 'net_income', 'eps_diluted', 'operating_cash_flow', 'capex']);

export type Period = 'FY' | 'Q';

export interface StatementRow {
  metric: string;
  label: string;
  /** `ratio` rows are fractions; `value` rows are in `unit`. */
  kind: 'value' | 'ratio';
  unit: string;
  values: (number | null)[];
}

export interface Statement {
  periods: { end: string; fiscalYear: number }[];
  rows: StatementRow[];
}

const div = (a: number | null | undefined, b: number | null | undefined) =>
  a === null || a === undefined || b === null || b === undefined || b === 0 ? null : a / b;

/** Reported metrics of `period` (newest `limit` periods) with margins, returns and free cash flow. */
export function statement(rows: readonly FundamentalRow[], period: Period, limit = 6): Statement {
  const own = rows.filter((r) => r.fiscal_period === period && r.metric in METRIC_LABELS);
  const ends = [...new Set(own.map((r) => r.period_end))].sort().reverse().slice(0, limit);
  const byKey = new Map(own.map((r) => [`${r.metric}|${r.period_end}`, r]));
  const value = (metric: string, end: string) => byKey.get(`${metric}|${end}`)?.value ?? null;
  const periods = ends.map((end) => ({ end, fiscalYear: own.find((r) => r.period_end === end)?.fiscal_year ?? Number(end.slice(0, 4)) }));
  const out: StatementRow[] = [];
  for (const [metric, label] of Object.entries(METRIC_LABELS)) {
    const values = ends.map((end) => value(metric, end));
    if (values.every((v) => v === null)) continue;
    const unit = own.find((r) => r.metric === metric)?.unit ?? '';
    out.push({ metric, label, kind: 'value', unit, values });
  }
  const derived: [string, string, (end: string) => number | null][] = [
    ['free_cash_flow', 'Free cash flow', (end) => {
      const ocf = value('operating_cash_flow', end);
      const capex = value('capex', end);
      return ocf === null || capex === null ? null : ocf - capex;
    }],
  ];
  for (const [metric, label, f] of derived) {
    const values = ends.map(f);
    if (values.some((v) => v !== null)) out.push({ metric, label, kind: 'value', unit: 'USD', values });
  }
  const ratios: [string, string, (end: string) => number | null][] = [
    ['gross_margin', 'Gross margin', (end) => div(value('gross_profit', end), value('revenue', end))],
    ['operating_margin', 'Operating margin', (end) => div(value('operating_income', end), value('revenue', end))],
    ['net_margin', 'Net margin', (end) => div(value('net_income', end), value('revenue', end))],
    ['return_on_equity', 'Return on equity', (end) => (period === 'FY' ? div(value('net_income', end), value('equity', end)) : null)],
    ['debt_to_equity', 'Long-term debt / equity', (end) => div(value('long_term_debt', end), value('equity', end))],
  ];
  for (const [metric, label, f] of ratios) {
    const values = ends.map(f);
    if (values.some((v) => v !== null)) out.push({ metric, label, kind: 'ratio', unit: '', values });
  }
  return { periods, rows: out };
}

export interface Valuation {
  /** Diluted EPS of the last four quarters, or of the last fiscal year when quarters are missing. */
  eps: number | null;
  epsBasis: 'TTM' | 'FY' | null;
  shares: number | null;
  marketCap: number | null;
  priceToEarnings: number | null;
  /** Revenue over the same basis as EPS. */
  revenue: number | null;
  priceToSales: number | null;
}

/** Trailing sum of a flow metric over the last four consecutive quarters, else the last fiscal year. */
function trailing(rows: readonly FundamentalRow[], metric: string): { value: number | null; basis: 'TTM' | 'FY' | null } {
  const quarters = rows.filter((r) => r.metric === metric && r.fiscal_period === 'Q').sort((a, b) => b.period_end.localeCompare(a.period_end));
  const last4 = quarters.slice(0, 4);
  const spanDays =
    last4.length === 4 ? (Date.parse(last4[0]!.period_end) - Date.parse(last4[3]!.period_end)) / 86_400_000 : Number.POSITIVE_INFINITY;
  // Four quarter ends span about nine months when consecutive.
  if (FLOWS.has(metric) && last4.length === 4 && spanDays > 240 && spanDays < 310) {
    return { value: last4.reduce((s, r) => s + r.value, 0), basis: 'TTM' };
  }
  const annual = rows.filter((r) => r.metric === metric && r.fiscal_period === 'FY').sort((a, b) => b.period_end.localeCompare(a.period_end))[0];
  return annual === undefined ? { value: null, basis: null } : { value: annual.value, basis: 'FY' };
}

/** Valuation at `price` from the latest share count and trailing earnings and revenue. */
export function valuation(rows: readonly FundamentalRow[], price: number | null): Valuation {
  const eps = trailing(rows, 'eps_diluted');
  const revenue = trailing(rows, 'revenue');
  const shares = rows.filter((r) => r.metric === 'shares_outstanding').sort((a, b) => b.period_end.localeCompare(a.period_end))[0]?.value ?? null;
  const marketCap = price === null || shares === null ? null : price * shares;
  return {
    eps: eps.value,
    epsBasis: eps.basis,
    shares,
    marketCap,
    priceToEarnings: eps.value !== null && eps.value > 0 ? div(price, eps.value) : null,
    revenue: revenue.value,
    priceToSales: div(marketCap, revenue.value),
  };
}
