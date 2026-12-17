/** Conversions from canonical primitives to Lightweight Charts v5 series data. */

import type { NormalizedBar } from '@quantterminal/sdk';
import type { CandlestickData, HistogramData, UTCTimestamp } from 'lightweight-charts';

/** LWC time is whole UTC seconds; bars are epoch milliseconds (minimum timeframe 1s). */
export function toChartTime(tsMs: number): UTCTimestamp {
  return Math.floor(tsMs / 1000) as UTCTimestamp;
}

/** Candles in ascending time order. Input must be one series sorted by `ts_open`. */
export function toCandles(bars: readonly NormalizedBar[]): CandlestickData<UTCTimestamp>[] {
  return bars.map((bar) => ({
    time: toChartTime(bar.ts_open),
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
  }));
}

/** Volume histogram coloured by candle direction. */
export function toVolume(
  bars: readonly NormalizedBar[],
  colors: { up: string; down: string },
): HistogramData<UTCTimestamp>[] {
  return bars.map((bar) => ({
    time: toChartTime(bar.ts_open),
    value: bar.volume,
    color: bar.close >= bar.open ? colors.up : colors.down,
  }));
}
