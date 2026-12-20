/**
 * Heikin Ashi candles: close = (O + H + L + C) / 4; open = (previous HA open + previous HA
 * close) / 2, seeded with (O + C) / 2 on the first bar; high and low also cover the HA open and
 * close.
 */
import type { NormalizedBar } from '@quantterminal/sdk';

export interface HeikinAshiBar {
  ts_open: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** The Heikin Ashi candle of `bar`, after `previous` (none for the first bar). */
export function heikinAshiNext(bar: NormalizedBar, previous: HeikinAshiBar | undefined): HeikinAshiBar {
  const close = (bar.open + bar.high + bar.low + bar.close) / 4;
  const open = previous === undefined ? (bar.open + bar.close) / 2 : (previous.open + previous.close) / 2;
  return { ts_open: bar.ts_open, open, close, high: Math.max(bar.high, open, close), low: Math.min(bar.low, open, close) };
}

/** Heikin Ashi candles of a whole series, oldest first. */
export function heikinAshi(bars: readonly NormalizedBar[]): HeikinAshiBar[] {
  const out: HeikinAshiBar[] = [];
  for (const bar of bars) out.push(heikinAshiNext(bar, out[out.length - 1]));
  return out;
}
