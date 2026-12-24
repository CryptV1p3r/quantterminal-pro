/**
 * Charts driven by price instead of time. Each function turns a time series into the bars of a
 * Renko, line break, range, Kagi or point and figure chart, so the rest of the workstation
 * (indicators, drawings, the legend) works on what is on screen, as it does for ordinary bars.
 *
 * Moves are read from closing prices, the convention for Renko, line break, Kagi and point and
 * figure charts; range bars walk each bar's open, nearer extreme, other extreme and close. The
 * step is given in price, by default the median true range rounded to one significant digit and a
 * half (1, 2, 2.5 or 5 times a power of ten), so it rarely changes as bars arrive.
 */

import type { NormalizedBar } from '@quantterminal/sdk';

import { spanOf } from '../workspace/barSpan.ts';
import type { PriceDrivenType } from './types.ts';

export interface SyntheticOptions {
  /** Brick, range, reversal or box size in price; `null` derives it from the series. */
  step: number | null;
  /** Line break: how many lines a reversal must break. */
  lines: number;
  /** Point and figure: boxes a reversal takes. */
  reversal: number;
}

export const DEFAULT_SYNTHETIC: SyntheticOptions = { step: null, lines: 3, reversal: 3 };

const NICE = [1, 2, 2.5, 5, 10] as const;

/** 1, 2, 2.5 or 5 times a power of ten, the nearest at or below `x`. */
export function roundStep(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return 1;
  const power = 10 ** Math.floor(Math.log10(x) + 1e-9);
  const lead = x / power;
  const nice = lead >= 5 ? 5 : lead >= 2.5 ? 2.5 : lead >= 2 ? 2 : 1;
  return Number((nice * power).toPrecision(12));
}

/** The default step of a series: its median true range, rounded. */
export function defaultStep(bars: readonly NormalizedBar[]): number {
  const ranges = bars.slice(1).map((bar, i) => {
    const previous = bars[i]?.close ?? bar.open;
    return Math.max(bar.high, previous) - Math.min(bar.low, previous);
  });
  ranges.sort((a, b) => a - b);
  const median = ranges[Math.floor(ranges.length / 2)] ?? 0;
  const last = Math.abs(bars.at(-1)?.close ?? 1);
  return roundStep(median > 0 ? median : last / 1000);
}

/** One synthetic bar before it gets its time. */
interface Move {
  /** The source bar that completed it. */
  at: number;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  quoteVolume: number;
  trades: number;
}

/**
 * Gives every move a time of its own: the time of its source bar, moves of one bar spread over the
 * bar's span, always later than the move before (charts need strictly rising times, in whole seconds).
 */
function toBars(source: readonly NormalizedBar[], moves: readonly Move[]): NormalizedBar[] {
  const first = source[0];
  if (first === undefined) return [];
  const span = spanOf(first.timeframe);
  const perBar = new Map<number, number>();
  for (const move of moves) perBar.set(move.at, (perBar.get(move.at) ?? 0) + 1);
  const seen = new Map<number, number>();
  let previous = Number.NEGATIVE_INFINITY;
  return moves.map((move) => {
    const bar = source[move.at] ?? first;
    const k = seen.get(move.at) ?? 0;
    seen.set(move.at, k + 1);
    const spread = Math.floor((span * k) / (perBar.get(move.at) ?? 1) / 1000) * 1000;
    const time = Math.max(bar.ts_open + spread, previous + 1000);
    previous = time;
    return {
      ...bar,
      ts_open: time,
      open: move.open,
      high: move.high,
      low: move.low,
      close: move.close,
      volume: move.volume,
      quote_volume: move.quoteVolume,
      trades_count: move.trades,
    };
  });
}

/** Volume since the last completed move, shared evenly by the moves one bar completes. */
class Flow {
  private volume = 0;
  private quote = 0;
  private trades = 0;

  add(bar: NormalizedBar): void {
    this.volume += bar.volume;
    this.quote += bar.quote_volume;
    this.trades += bar.trades_count;
  }

  /** What `count` moves get each. */
  take(count: number): Pick<Move, 'volume' | 'quoteVolume' | 'trades'> {
    const out = { volume: this.volume / count, quoteVolume: this.quote / count, trades: Math.round(this.trades / count) };
    this.volume = 0;
    this.quote = 0;
    this.trades = 0;
    return out;
  }
}

const TINY = 1e-9;
/** Price on the grid, without the rounding noise repeated additions leave. */
const onGrid = (price: number) => Number(price.toPrecision(12));

/** Renko: a brick for each full step the close moves; a reversal needs two steps from the last close. */
export function renko(bars: readonly NormalizedBar[], step: number): NormalizedBar[] {
  const first = bars[0];
  if (first === undefined || !(step > 0)) return [];
  const moves: Move[] = [];
  const flow = new Flow();
  const base = Math.round(first.open / step);
  /** The last brick, in steps: from `low` to `low + 1`; `up` its direction. */
  let low = base;
  let up: boolean | null = null;
  bars.forEach((bar, at) => {
    flow.add(bar);
    const close = bar.close / step;
    const fresh: [number, number][] = [];
    for (;;) {
      const top = up === null ? base : low + 1;
      const bottom = up === null ? base : low;
      if (close >= top + 1 - TINY) {
        fresh.push([top, top + 1]);
        low = top;
        up = true;
      } else if (close <= bottom - 1 + TINY) {
        fresh.push([bottom, bottom - 1]);
        low = bottom - 1;
        up = false;
      } else break;
    }
    if (fresh.length === 0) return;
    const share = flow.take(fresh.length);
    for (const [open, end] of fresh) {
      const [o, c] = [onGrid(open * step), onGrid(end * step)];
      moves.push({ at, open: o, close: c, high: Math.max(o, c), low: Math.min(o, c), ...share });
    }
  });
  return toBars(bars, moves);
}

/** Line break: a new line when the close passes the last line; a reversal must break the last `lines` lines. */
export function lineBreak(bars: readonly NormalizedBar[], lines: number): NormalizedBar[] {
  const first = bars[0];
  if (first === undefined) return [];
  const moves: Move[] = [];
  const flow = new Flow();
  bars.forEach((bar, at) => {
    flow.add(bar);
    const last = moves.at(-1);
    let open: number;
    if (last === undefined) {
      if (bar.close === first.open) return;
      open = first.open;
    } else {
      const recent = moves.slice(-Math.max(1, lines));
      const high = Math.max(...recent.map((m) => m.high));
      const low = Math.min(...recent.map((m) => m.low));
      const up = last.close > last.open;
      if (up ? bar.close > last.close : bar.close < last.close) open = last.close;
      else if (up ? bar.close < low : bar.close > high) open = last.open;
      else return;
    }
    moves.push({ at, open, close: bar.close, high: Math.max(open, bar.close), low: Math.min(open, bar.close), ...flow.take(1) });
  });
  return toBars(bars, moves);
}

/** Range bars: every bar spans `step`, high to low; the newest may still be filling. */
export function rangeBars(bars: readonly NormalizedBar[], step: number): NormalizedBar[] {
  const first = bars[0];
  if (first === undefined || !(step > 0)) return [];
  const moves: Move[] = [];
  const flow = new Flow();
  let open = first.open;
  let high = open;
  let low = open;
  let close = open;
  bars.forEach((bar, at) => {
    flow.add(bar);
    const path = bar.close >= bar.open ? [bar.open, bar.low, bar.high, bar.close] : [bar.open, bar.high, bar.low, bar.close];
    const done: Omit<Move, 'volume' | 'quoteVolume' | 'trades'>[] = [];
    for (const price of path) {
      for (;;) {
        if (price > low + step + TINY * step) {
          const edge = onGrid(low + step);
          done.push({ at, open, high: edge, low, close: edge });
          open = high = low = close = edge;
        } else if (price < high - step - TINY * step) {
          const edge = onGrid(high - step);
          done.push({ at, open, high, low: edge, close: edge });
          open = high = low = close = edge;
        } else break;
      }
      high = Math.max(high, price);
      low = Math.min(low, price);
      close = price;
    }
    if (done.length > 0) {
      const share = flow.take(done.length);
      for (const move of done) moves.push({ ...move, ...share });
    }
  });
  if (high > low) moves.push({ at: bars.length - 1, open, high, low, close, ...flow.take(1) });
  return toBars(bars, moves);
}

/** Kagi: one bar per vertical line, from its start (open) to its end (close); it turns after a move of `step` back. */
export function kagi(bars: readonly NormalizedBar[], step: number): NormalizedBar[] {
  const first = bars[0];
  if (first === undefined || !(step > 0)) return [];
  const moves: Move[] = [];
  const flow = new Flow();
  let start = first.close;
  let end = first.close;
  let endAt = 0;
  const finish = (): void => {
    moves.push({ at: endAt, open: start, close: end, high: Math.max(start, end), low: Math.min(start, end), ...flow.take(1) });
  };
  bars.forEach((bar, at) => {
    const price = bar.close;
    if (start === end) {
      if (Math.abs(price - start) >= step) {
        end = price;
        endAt = at;
      }
    } else if (end > start ? price > end : price < end) {
      end = price;
      endAt = at;
    } else if (Math.abs(end - price) >= step) {
      finish();
      start = end;
      end = price;
      endAt = at;
    }
    flow.add(bar);
  });
  if (start !== end) finish();
  return toBars(bars, moves);
}

/** Point and figure: one bar per column (X when it closes above its open, O below); boxes are `step` high. */
export function pointFigure(bars: readonly NormalizedBar[], step: number, reversal: number): NormalizedBar[] {
  const first = bars[0];
  if (first === undefined || !(step > 0)) return [];
  const moves: Move[] = [];
  const flow = new Flow();
  /** Column edges in boxes. */
  let from = Math.round(first.close / step);
  let to = from;
  let at = 0;
  const finish = (): void => {
    const [open, close] = [onGrid(from * step), onGrid(to * step)];
    moves.push({ at, open, close, high: Math.max(open, close), low: Math.min(open, close), ...flow.take(1) });
  };
  bars.forEach((bar, i) => {
    const up = Math.floor(bar.close / step + TINY);
    const down = Math.ceil(bar.close / step - TINY);
    if (to >= from && up > to) {
      to = up;
      at = i;
    } else if (to <= from && down < to) {
      to = down;
      at = i;
    } else if (to > from && down <= to - reversal) {
      finish();
      from = to - 1;
      to = down;
      at = i;
    } else if (to < from && up >= to + reversal) {
      finish();
      from = to + 1;
      to = up;
      at = i;
    }
    flow.add(bar);
  });
  if (to !== from) finish();
  return toBars(bars, moves);
}

/** Bars a price-driven chart may always be cut into; a long series may be cut into three for each bar of its own. */
const MOST_BARS = 20_000;

/** How far the price a chart is built from travels: closes for Renko, each bar's walk for range bars. */
function travel(type: PriceDrivenType, bars: readonly NormalizedBar[]): number {
  let sum = 0;
  let last = bars[0]?.open ?? 0;
  for (const bar of bars) {
    const body = Math.abs(bar.close - bar.open);
    sum += type === 'renko' ? Math.abs(bar.close - last) : Math.abs(bar.open - last) + 2 * (bar.high - bar.low) - body;
    last = bar.close;
  }
  return sum;
}

/**
 * The step a chart of `bars` is built with: the one chosen or the default, raised where it would
 * cut the series into more bars than a page can draw (0.01 on a price of 68,000).
 */
export function stepOf(type: PriceDrivenType, bars: readonly NormalizedBar[], options: SyntheticOptions = DEFAULT_SYNTHETIC): number {
  const wanted = options.step !== null && options.step > 0 ? options.step : defaultStep(bars);
  // The other types make at most one bar of each bar, whatever the step.
  if (type !== 'renko' && type !== 'range_bars') return wanted;
  const least = travel(type, bars) / Math.max(MOST_BARS, 3 * bars.length);
  if (wanted >= least) return wanted;
  const power = 10 ** Math.floor(Math.log10(least));
  return Number(((NICE.find((n) => n * power >= least) ?? 10) * power).toPrecision(12));
}

export interface SyntheticSeries {
  step: number;
  bars: NormalizedBar[];
}

/** The bars a price-driven chart shows for `bars`, and the step they were built with. */
export function synthesize(type: PriceDrivenType, bars: readonly NormalizedBar[], options: SyntheticOptions = DEFAULT_SYNTHETIC): SyntheticSeries {
  const step = stepOf(type, bars, options);
  switch (type) {
    case 'renko':
      return { step, bars: renko(bars, step) };
    case 'line_break':
      return { step, bars: lineBreak(bars, options.lines) };
    case 'range_bars':
      return { step, bars: rangeBars(bars, step) };
    case 'kagi':
      return { step, bars: kagi(bars, step) };
    case 'point_figure':
      return { step, bars: pointFigure(bars, step, options.reversal) };
  }
}

const cache = new WeakMap<readonly NormalizedBar[], Map<string, SyntheticSeries>>();

/** {@link synthesize}, once per bar array and options. */
export function syntheticSeries(type: PriceDrivenType, bars: readonly NormalizedBar[], options: SyntheticOptions = DEFAULT_SYNTHETIC): SyntheticSeries {
  let known = cache.get(bars);
  if (known === undefined) {
    known = new Map();
    cache.set(bars, known);
  }
  const key = JSON.stringify([type, options]);
  let out = known.get(key);
  if (out === undefined) {
    out = synthesize(type, bars, options);
    known.set(key, out);
  }
  return out;
}
