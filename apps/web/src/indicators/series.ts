/** Conversions from quant-core indicator output to Lightweight Charts line data. */

import type { BarArrays, IndicatorSeries, IndicatorSpec } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import type { LineData, UTCTimestamp, WhitespaceData } from 'lightweight-charts';

import { toChartTime } from '../chart/adapters.ts';

/** Bar columns for `computeIndicator`, one array per field. */
export function toBarArrays(bars: readonly NormalizedBar[]): BarArrays {
  const n = bars.length;
  const open = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  const close = new Float64Array(n);
  const volume = new Float64Array(n);
  const tsOpenMs = new Float64Array(n);
  bars.forEach((bar, i) => {
    open[i] = bar.open;
    high[i] = bar.high;
    low[i] = bar.low;
    close[i] = bar.close;
    volume[i] = bar.volume;
    tsOpenMs[i] = bar.ts_open;
  });
  return { open, high, low, close, volume, tsOpenMs };
}

/**
 * Line data for one indicator output, shifted `series.offset` bars. Values pushed past the
 * last bar get times `stepMs` apart; values shifted before the first bar are dropped; warm-up
 * `NaN`s become whitespace so the line starts where the indicator does. `colorAt` colours the
 * points of a plot that follows its value (by position in `series.values`).
 */
export function toLineData(
  series: IndicatorSeries,
  tsOpenMs: readonly number[],
  stepMs: number,
  colorAt: ((i: number) => string) | null = null,
): (LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>)[] {
  const last = tsOpenMs.length - 1;
  const out: (LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>)[] = [];
  series.values.forEach((value, i) => {
    const target = i + series.offset;
    if (target < 0 || last < 0) return;
    const ts = target <= last ? (tsOpenMs[target] ?? 0) : (tsOpenMs[last] ?? 0) + (target - last) * stepMs;
    const time = toChartTime(ts);
    out.push(!Number.isFinite(value) ? { time } : colorAt === null ? { time, value } : { time, value, color: colorAt(i) });
  });
  return out;
}

/** A line as it stands on the chart: the values given to it and the bar times they were drawn at. */
export interface DrawnLine {
  series: IndicatorSeries;
  times: readonly number[];
}

/**
 * The first bar whose point must be drawn again to turn `drawn` into `series`, when updating the
 * newest points is enough: a tick or a new bar leaves every earlier value alone, and redrawing
 * 50,000 points of six lines blocks the page for a third of a second, against 4 ms for their
 * tails. `null` asks for the whole line: Lightweight Charts can only change its newest point or
 * append, and shifted lines (`offset`) end elsewhere than the bars do.
 */
export function changedFrom(drawn: DrawnLine | undefined, series: IndicatorSeries, times: readonly number[]): number | null {
  if (drawn === undefined || series.offset !== 0 || drawn.series.offset !== 0 || series.values.length !== times.length) return null;
  const count = drawn.times.length;
  if (count === 0 || times.length < count || drawn.series.values.length !== count) return null;
  for (let i = 0; i < count - 1; i += 1) {
    if (times[i] !== drawn.times[i] || !Object.is(series.values[i], drawn.series.values[i])) return null;
  }
  return times[count - 1] === drawn.times[count - 1] ? count - 1 : null;
}

/**
 * The zig zag as a line to draw: each turning point on its own bar instead of the bar that
 * confirmed it, joined across the bars between, and the furthest price of the leg under way.
 */
export function zigzagLine(all: readonly IndicatorSeries[]): IndicatorSeries[] {
  const output = (name: string) => all.find((s) => s.name === name)?.values ?? new Float64Array();
  const [pivot, age, swing, swingAge] = [output('pivot'), output('pivot_age'), output('swing'), output('swing_age')];
  const values = new Float64Array(pivot.length).fill(Number.NaN);
  pivot.forEach((price, i) => {
    if (!Number.isNaN(price)) values[i - (age[i] ?? 0)] = price;
  });
  const last = pivot.length - 1;
  const reach = swing[last];
  if (reach !== undefined && !Number.isNaN(reach)) values[last - (swingAge[last] ?? 0)] = reach;
  return [{ name: 'pivot', offset: 0, values }];
}

/** Catalog entries grouped by category, in catalog order, for the indicator picker. */
export function groupByCategory(catalog: readonly IndicatorSpec[]): [string, IndicatorSpec[]][] {
  const groups = new Map<string, IndicatorSpec[]>();
  for (const spec of catalog) {
    const list = groups.get(spec.category) ?? [];
    list.push(spec);
    groups.set(spec.category, list);
  }
  return [...groups.entries()];
}

/**
 * Lightweight Charts joins a line across whitespace points; a line that should stop between
 * runs of values (session VWAP from one session to the next) gets a transparent segment there:
 * the last point before each gap starts a transparent stretch that the next value ends. The very
 * last value keeps its colour, since nothing follows it and the line's label is painted in it.
 */
export function breakAtGaps<T extends { time: UTCTimestamp }>(data: readonly (T | (T & { value: number }))[], transparent = 'rgba(0, 0, 0, 0)'): (T | (T & { value: number; color?: string }))[] {
  const last = data.findLastIndex((item) => 'value' in item);
  return data.map((item, i) => {
    const next = data[i + 1];
    return i < last && 'value' in item && next !== undefined && !('value' in next) ? { ...item, color: transparent } : item;
  });
}
