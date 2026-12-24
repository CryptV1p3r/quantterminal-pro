/**
 * Timeframe changes: bars of a lower timeframe aggregated into a higher one, so a pane can show
 * any multiple of the timeframe the lake holds.
 *
 * Buckets are aligned to the UTC epoch for intraday and daily timeframes, to Monday 00:00 UTC
 * for weekly ones (the convention of most charting platforms) and to calendar months in UTC, so
 * that `3M` is a quarter and `12M` a year. A bucket's bar opens with its first bar, closes with
 * its last, and sums volume, quote volume and trade counts; funding rate and open interest take
 * the last bar's value.
 */

import { timeframeDurationMs, type NormalizedBar } from '@quantterminal/sdk';

import { monthsOf, spanOf } from './barSpan.ts';

const DAY_MS = 86_400_000;
/** 1970-01-05 was the first Monday after the epoch. */
const MONDAY_OFFSET_MS = 4 * DAY_MS;

/** Timeframes the workspace offers, ascending. */
export const TIMEFRAMES = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '12h', '1d', '1w'] as const;

/** Start of the `timeframe` bucket that holds `tsMs`. */
export function bucketStart(tsMs: number, timeframe: string): number {
  const months = monthsOf(timeframe);
  if (months !== null) {
    const d = new Date(tsMs);
    const month = (d.getUTCFullYear() - 1970) * 12 + d.getUTCMonth();
    return Date.UTC(1970, Math.floor(month / months) * months);
  }
  const durationMs = spanOf(timeframe);
  const offset = timeframe.endsWith('w') ? MONDAY_OFFSET_MS : 0;
  return Math.floor((tsMs - offset) / durationMs) * durationMs + offset;
}

/** Whether bars of `from` can be aggregated into `to` (a whole multiple, weekly and monthly alignment kept). */
export function canResample(from: string, to: string): boolean {
  const a = timeframeDurationMs(from);
  const months = monthsOf(to);
  if (months !== null) {
    const own = monthsOf(from);
    // A month starts with a day, so whatever fills days fills months; weeks and three-day bars lie across them.
    return own === null ? a !== undefined && DAY_MS % a === 0 : months % own === 0;
  }
  const b = timeframeDurationMs(to);
  if (a === undefined || b === undefined || b < a || b % a !== 0) return false;
  // Weekly buckets start on Mondays; only daily or finer bars (or weekly ones) fit them.
  if (to.endsWith('w') && a > DAY_MS && !from.endsWith('w')) return false;
  return true;
}

/** Aggregates one series (sorted by `ts_open`) into `timeframe`. */
export function resample(bars: readonly NormalizedBar[], timeframe: string): NormalizedBar[] {
  const first = bars[0];
  if (first === undefined) return [];
  if (first.timeframe === timeframe) return [...bars];
  if (!canResample(first.timeframe, timeframe)) {
    throw new RangeError(`cannot build ${timeframe} bars from ${first.timeframe} bars`);
  }
  const out: NormalizedBar[] = [];
  let current: NormalizedBar | null = null;
  for (const bar of bars) {
    const start = bucketStart(bar.ts_open, timeframe);
    if (current !== null && current.ts_open === start) {
      current.high = Math.max(current.high, bar.high);
      current.low = Math.min(current.low, bar.low);
      current.close = bar.close;
      current.volume += bar.volume;
      current.quote_volume += bar.quote_volume;
      current.trades_count += bar.trades_count;
      if (bar.funding_rate !== undefined) current.funding_rate = bar.funding_rate;
      if (bar.open_interest !== undefined) current.open_interest = bar.open_interest;
      continue;
    }
    current = { ...bar, timeframe, ts_open: start };
    out.push(current);
  }
  return out;
}
