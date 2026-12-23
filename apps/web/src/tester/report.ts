/**
 * What the Strategy Tester's report shows, worked out from a finished backtest: the account next
 * to buying and holding, results by period and by side, the spread of trade returns, streaks, and
 * how far each trade went for and against the position. The figures of the backtest itself (Sharpe,
 * drawdown and so on) come from the core and are not computed here.
 */

import type { Trade } from '@quantterminal/quant-wasm/strategy';
import type { NormalizedBar } from '@quantterminal/sdk';

type Bars = readonly Pick<NormalizedBar, 'ts_open' | 'open' | 'high' | 'low' | 'close'>[];

/** Share of its highest value so far that the account had lost at each bar, `0` or below. */
export function drawdowns(equity: readonly number[], initial: number): number[] {
  let peak = initial;
  return equity.map((value) => {
    peak = Math.max(peak, value);
    return peak > 0 ? value / peak - 1 : 0;
  });
}

/** The account of someone who put `initial` in at the first open and never sold, or `null` where prices are not above zero. */
export function buyAndHold(bars: Bars, initial: number): number[] | null {
  const first = bars[0]?.open ?? 0;
  if (!(first > 0) || bars.some((b) => b.close < 0)) return null;
  return bars.map((b) => (initial * b.close) / first);
}

/** Days of bars before a result says something about a year: a good afternoon, repeated every day, grows without bound. */
export const YEARLY_DAYS = 30;

/** Whether `bars` cover enough time for figures per year. */
export function coversYearly(bars: Bars): boolean {
  const [first, last] = [bars[0], bars.at(-1)];
  return first !== undefined && last !== undefined && last.ts_open - first.ts_open >= YEARLY_DAYS * 86_400_000;
}

export const PERIODS = ['month', 'quarter', 'year'] as const;
export type Period = (typeof PERIODS)[number];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The calendar period of a time, in UTC: `Mar 2026`, `Q1 2026` or `2026`. */
export function periodOf(ms: number, period: Period): string {
  const at = new Date(ms);
  const year = String(at.getUTCFullYear());
  if (period === 'year') return year;
  return period === 'month' ? `${MONTHS[at.getUTCMonth()]} ${year}` : `Q${Math.floor(at.getUTCMonth() / 3) + 1} ${year}`;
}

export interface PeriodResult {
  label: string;
  /** Profit of the account over the period, open positions included. */
  pnl: number;
  /** The same as a share of the account at its start. */
  change: number;
  /** Profit of buying and holding, where it is known. */
  hold: number | null;
  /** Trades closed in it. */
  trades: number;
}

/** Results by calendar period, oldest first. The equity at a bar's close belongs to the period the bar opened in. */
export function byPeriod(bars: Bars, equity: readonly number[], hold: readonly number[] | null, trades: readonly Trade[], initial: number, period: Period): PeriodResult[] {
  const out: PeriodResult[] = [];
  let [before, heldBefore] = [initial, initial];
  bars.forEach((bar, i) => {
    const label = periodOf(bar.ts_open, period);
    const [value, held] = [equity[i] ?? before, hold?.[i] ?? null];
    const next = bars[i + 1];
    if (next !== undefined && periodOf(next.ts_open, period) === label) return;
    out.push({ label, pnl: value - before, change: before > 0 ? value / before - 1 : 0, hold: held === null ? null : held - heldBefore, trades: 0 });
    before = value;
    if (held !== null) heldBefore = held;
  });
  const rows = new Map(out.map((row) => [row.label, row]));
  for (const trade of trades) {
    const row = rows.get(periodOf(trade.exit_ts, period));
    if (row !== undefined) row.trades += 1;
  }
  return out;
}

export interface SideResult {
  trades: number;
  wins: number;
  /** Sum of the winning trades. */
  profit: number;
  /** Sum of the losing trades, `0` or below. */
  loss: number;
  net: number;
  fees: number;
  averageWin: number | null;
  averageLoss: number | null;
  best: number | null;
  worst: number | null;
  /** Bars a winning and a losing trade lasted on average. */
  winBars: number | null;
  lossBars: number | null;
}

/** Lowest and highest of a list of any length; `null` when it is empty. */
function extremes(values: readonly number[]): [number, number] | null {
  let [low, high] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const value of values) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  return values.length === 0 ? null : [low, high];
}

const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);

/** Totals of a set of trades. A trade that made exactly nothing counts as neither won nor lost. */
export function totals(trades: readonly Trade[]): SideResult {
  const won = trades.filter((t) => t.pnl > 0);
  const lost = trades.filter((t) => t.pnl < 0);
  const profit = won.reduce((sum, t) => sum + t.pnl, 0);
  const loss = lost.reduce((sum, t) => sum + t.pnl, 0);
  const range = extremes(trades.map((t) => t.return_on_equity));
  const bars = (list: readonly Trade[]) => mean(list.map((t) => t.exit_index - t.entry_index));
  return {
    trades: trades.length,
    wins: won.length,
    profit,
    loss,
    net: profit + loss,
    fees: trades.reduce((sum, t) => sum + t.fees, 0),
    averageWin: mean(won.map((t) => t.return_on_equity)),
    averageLoss: mean(lost.map((t) => t.return_on_equity)),
    best: range?.[1] ?? null,
    worst: range?.[0] ?? null,
    winBars: bars(won),
    lossBars: bars(lost),
  };
}

/** The longest runs of winning and of losing trades. */
export function streaks(trades: readonly Trade[]): { wins: number; losses: number } {
  const longest = { wins: 0, losses: 0 };
  let run = 0;
  for (const { pnl } of trades) {
    const sign = Math.sign(pnl);
    run = sign === 0 ? 0 : Math.sign(run) === sign ? run + sign : sign;
    longest.wins = Math.max(longest.wins, run);
    longest.losses = Math.max(longest.losses, -run);
  }
  return longest;
}

export interface ReturnBin {
  /** Returns from `from` up to, not including, `to`. */
  from: number;
  to: number;
  count: number;
}

const STEPS = [1, 2, 2.5, 5, 10];

/** Trade returns in even steps of a round size, at most `most` of them; zero is always an edge, so no bar mixes wins and losses. */
export function returnBins(trades: readonly Trade[], most = 24): ReturnBin[] {
  const returns = trades.map((t) => t.return_on_equity);
  const range = extremes(returns);
  if (range === null) return [];
  const [low, high] = [Math.min(0, range[0]), Math.max(0, range[1])];
  const span = high - low;
  if (!(span > 0)) return [{ from: 0, to: 0, count: returns.length }];
  // Two bins are kept back: the outermost ones reach past the lowest and the highest return.
  const least = span / (most - 2);
  const power = 10 ** Math.floor(Math.log10(least));
  const step = (STEPS.find((s) => s * power >= least) ?? 10) * power;
  const binOf = (value: number) => Math.floor(value / step + 1e-9);
  const [first, last] = [binOf(low), binOf(high)];
  const bins = Array.from({ length: last - first + 1 }, (_, i): ReturnBin => ({ from: (first + i) * step, to: (first + i + 1) * step, count: 0 }));
  for (const value of returns) {
    const bin = bins[binOf(value) - first];
    if (bin !== undefined) bin.count += 1;
  }
  return bins;
}

/**
 * The best and the worst a trade stood at while it was open, as shares of its entry price. The bars
 * before the exit bar count whole; of the exit bar only the exit price does, because what it did
 * after the exit cannot be told apart.
 */
export function excursions(trade: Trade, bars: Bars): { best: number; worst: number } {
  let [high, low] = [Math.max(trade.entry_price, trade.exit_price), Math.min(trade.entry_price, trade.exit_price)];
  for (let i = trade.entry_index; i < trade.exit_index; i += 1) {
    const bar = bars[i];
    if (bar === undefined) break;
    high = Math.max(high, bar.high);
    low = Math.min(low, bar.low);
  }
  const unit = Math.abs(trade.entry_price);
  if (unit === 0) return { best: 0, worst: 0 };
  const [up, down] = [(high - trade.entry_price) / unit, (low - trade.entry_price) / unit];
  return trade.side === 'LONG' ? { best: up, worst: down } : { best: -down, worst: -up };
}

/** One row of the trade list. */
export interface TradeRow {
  /** Counted from 1, in the order the trades closed. */
  number: number;
  trade: Trade;
  best: number;
  worst: number;
  /** Profit of this trade and all before it. */
  total: number;
}

export function tradeRows(trades: readonly Trade[], bars: Bars): TradeRow[] {
  let total = 0;
  return trades.map((trade, i) => {
    total += trade.pnl;
    return { number: i + 1, trade, ...excursions(trade, bars), total };
  });
}

/** Why a trade closed, in words. */
export const EXIT_WORDS: Record<Trade['exit_reason'], string> = {
  SIGNAL: 'Signal',
  REVERSE: 'Reversed',
  STOP: 'Stop',
  TARGET: 'Target',
  END_OF_DATA: 'Still open',
};

/** The trade list as CSV, times in UTC. */
export function tradesCsv(rows: readonly TradeRow[]): string {
  const head = 'number,side,entry_time,entry_price,exit_time,exit_price,quantity,exit_reason,pnl,return_on_equity,r_multiple,fees,run_up,drawdown,cumulative_pnl';
  const lines = rows.map(({ number, trade: t, best, worst, total }) =>
    [number, t.side, new Date(t.entry_ts).toISOString(), t.entry_price, new Date(t.exit_ts).toISOString(), t.exit_price, t.qty, t.exit_reason, t.pnl, t.return_on_equity, t.r_multiple ?? '', t.fees, best, worst, total].join(','),
  );
  return `${[head, ...lines].join('\n')}\n`;
}
