/** Conversions from canonical primitives to Lightweight Charts v5 series data. */

import type { NormalizedBar } from '@quantterminal/sdk';
import type { CandlestickData, HistogramData, UTCTimestamp } from 'lightweight-charts';

import type { ColorBase } from './settings.ts';

/** LWC time is whole UTC seconds; bars are epoch milliseconds (minimum timeframe 1s). */
export function toChartTime(tsMs: number): UTCTimestamp {
  return Math.floor(tsMs / 1000) as UTCTimestamp;
}

/** Whether a bar counts as risen: against its own open, or against the close of the bar before it (`before`; the first has none). */
export const hasRisen = (bar: Pick<NormalizedBar, 'open' | 'close'>, before: Pick<NormalizedBar, 'close'> | undefined, by: ColorBase): boolean => bar.close >= (by === 'previous' ? (before?.close ?? bar.open) : bar.open);

/** Colours of one candle, for a chart that does not colour by open and close as the library does. */
export interface CandlePaint {
  color: string;
  borderColor: string;
  wickColor: string;
}

/**
 * Candles in ascending time order. Input must be one series sorted by `ts_open`; `paint` gives each
 * its own colours and `before` is the bar ahead of the first.
 */
export function toCandles(bars: readonly NormalizedBar[], paint?: ((bar: NormalizedBar, before: NormalizedBar | undefined) => CandlePaint) | null, before?: NormalizedBar): CandlestickData<UTCTimestamp>[] {
  return bars.map((bar, i) => ({
    time: toChartTime(bar.ts_open),
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    ...paint?.(bar, bars[i - 1] ?? before),
  }));
}

/** Volume histogram coloured like the candles. */
export function toVolume(bars: readonly NormalizedBar[], colors: { up: string; down: string; by: ColorBase }, before?: NormalizedBar): HistogramData<UTCTimestamp>[] {
  return bars.map((bar, i) => ({
    time: toChartTime(bar.ts_open),
    value: bar.volume,
    color: hasRisen(bar, bars[i - 1] ?? before, colors.by) ? colors.up : colors.down,
  }));
}

/**
 * Decimals to quote a series in: as many as its prices carry, but no more than about six
 * significant digits (so computed prices do not print eight decimals on a 1,000 price).
 */
export function priceDecimals(bars: readonly NormalizedBar[]): number {
  let decimals = 0;
  let magnitude = Number.NEGATIVE_INFINITY;
  for (const bar of bars.slice(-50)) {
    const text = String(bar.close);
    const dot = text.indexOf('.');
    if (dot >= 0 && !text.includes('e')) decimals = Math.max(decimals, text.length - dot - 1);
    if (bar.close > 0) magnitude = Math.max(magnitude, Math.floor(Math.log10(bar.close)));
  }
  const digits = Number.isFinite(magnitude) ? 5 - magnitude : 2;
  return Math.min(Math.max(decimals, 2), Math.max(2, digits), 8);
}
