/**
 * Where the lines of a drawing are at a given bar, for alerts that watch them. Lines are straight on
 * the chart, so they are worked out as it draws them: over bars rather than time, and on a
 * logarithmic scale over the logarithm of the price. A line is followed past its right end, where new
 * bars come in; before its start there is nothing to reach.
 */

import type { NormalizedBar } from '@quantterminal/sdk';

import { DRAWING_LABELS, fibLevels, propOf, ratiosOf, type Anchor, type Drawing, type TimeIndex } from './model.ts';
import { GANN_SHARES, anchoredVwap, barSpan, once, regressionOf } from './shapes.ts';

/** A line of a drawing an alert can watch. */
export interface DrawnLevel {
  id: string;
  /** `Trend line`, `Parallel channel, upper line`. */
  name: string;
  /** The same inside a sentence: `the trend line`, `the upper line of the parallel channel`. */
  phrase: string;
}

/** The bars a drawing lies on. */
export interface LevelWorld {
  bars: readonly NormalizedBar[];
  barTimes: readonly number[];
  index: TimeIndex;
  /** The scale the drawing was looked at on. */
  log: boolean;
}

const EDGES = [['upper', 'upper line'], ['lower', 'lower line']] as const;
const BOX = [['top', 'top'], ['bottom', 'bottom']] as const;
const LEVEL = 'level:';

/** `Trend line` as it reads inside a sentence; proper names keep their capital. */
const inText = (label: string): string => (/^(Fibonacci|Gann)/.test(label) ? label : `${label.charAt(0).toLowerCase()}${label.slice(1)}`);
/** What an alert says about reaching the area of a drawing. */
export const zonePhrase = (kind: Drawing['kind']): string => `the ${inText(DRAWING_LABELS[kind])}`;

/** The lines of `drawing` that have a price at every bar, the likeliest to watch first. */
export function linesOfDrawing(drawing: Pick<Drawing, 'kind' | 'props'>): DrawnLevel[] {
  const label = DRAWING_LABELS[drawing.kind];
  const named = (parts: readonly (readonly [id: string, name: string])[]): DrawnLevel[] => parts.map(([id, name]) => ({ id, name: `${label}, ${name}`, phrase: `the ${name} of the ${inText(label)}` }));
  const single = (id: string): DrawnLevel => ({ id, name: label, phrase: `the ${inText(label)}` });
  const levels = (ratios: readonly (readonly [number, string])[]) => named(ratios.map(([ratio, name]) => [`${LEVEL}${ratio}`, name]));
  switch (drawing.kind) {
    case 'trendline':
    case 'ray':
    case 'extended':
    case 'info_line':
    case 'arrow':
    case 'hline':
    case 'hray':
    case 'crossline':
    case 'price_label':
      return [single('line')];
    case 'channel':
      return named([...EDGES, ...(propOf<boolean>(drawing, 'middle') ? ([['middle', 'middle line']] as const) : [])]);
    case 'regression':
    case 'pitchfork':
      return named([...EDGES, ['middle', 'middle line']]);
    case 'fib':
    case 'fib_ext':
    case 'fib_fan':
      return levels(ratiosOf(drawing).map((r) => [r, String(r)]));
    case 'gann_fan':
      return levels(GANN_SHARES);
    case 'long_position':
    case 'short_position':
      return named([['entry', 'entry'], ['target', 'target'], ['stop', 'stop']]);
    case 'rectangle':
      return named([...BOX, ...(propOf<boolean>(drawing, 'middle') ? ([['middle', 'middle line']] as const) : [])]);
    case 'price_range':
    case 'date_price_range':
      return named(BOX);
    case 'avwap':
      return [single('middle'), ...(propOf<boolean>(drawing, 'bands') ? named([['upper', 'upper band'], ['lower', 'lower band']]) : [])];
    case 'head_shoulders':
      return named([['line', 'neckline']]);
    default:
      return [];
  }
}

/** The two lines around the area of a drawing, for alerts on entering and leaving it. */
export function zoneOfDrawing(drawing: Pick<Drawing, 'kind' | 'props'>): readonly [string, string] | null {
  const ids = new Set(linesOfDrawing(drawing).map((l) => l.id));
  if (ids.has('upper') && ids.has('lower')) return ['lower', 'upper'];
  return ids.has('top') ? ['bottom', 'top'] : null;
}

/** What a drawing says; an alert that watches it starts again when it changes. */
export const drawnKey = (drawing: Pick<Drawing, 'kind' | 'anchors' | 'props'>): string => JSON.stringify([drawing.kind, drawing.anchors, drawing.props ?? {}]);

/** A point in the space where drawn lines are straight. */
interface Spot {
  x: number;
  v: number;
}

/** The price of a line of `drawing` at the bar that opens at `time`, or `null` where it has none. */
export function levelAt(drawing: Pick<Drawing, 'kind' | 'anchors' | 'props'>, line: string, time: number, world: LevelWorld): number | null {
  const at = world.index.toLogical(time);
  const { anchors } = drawing;
  // A logarithmic scale has no place for prices at or below zero.
  const log = world.log && anchors.every((a) => a.price > 0);
  const up = (price: number) => (log ? Math.log(price) : price);
  const down = (v: number): number | null => {
    const price = log ? Math.exp(v) : v;
    return Number.isFinite(price) ? price : null;
  };
  if (at === null) return null;
  const spots: Spot[] = [];
  for (const a of anchors) {
    const x = world.index.toLogical(a.time);
    if (x === null) return null;
    spots.push({ x, v: up(a.price) });
  }
  const [a, b, c] = spots;
  const [first, second, third] = anchors;
  if (a === undefined || first === undefined) return null;

  /** The line through `p` and `q` at this bar, moved by `shift`. */
  const through = (p: Spot, q: Spot, { shift = 0, start = Math.min(p.x, q.x) }: { shift?: number; start?: number } = {}): number | null =>
    p.x === q.x || at < start ? null : down(p.v + ((q.v - p.v) * (at - p.x)) / (q.x - p.x) + shift);
  const flat = (price: number, start = Number.NEGATIVE_INFINITY): number | null => (at < start ? null : price);
  const left = (on: boolean, start: number) => (on ? Number.NEGATIVE_INFINITY : start);
  const prop = (name: string) => propOf<boolean>(drawing, name);

  switch (drawing.kind) {
    case 'hline':
    case 'crossline':
    case 'price_label':
      return flat(first.price);
    case 'hray':
      return flat(first.price, a.x);
    case 'avwap': {
      const [from] = barSpan(world.barTimes, first.time, first.time);
      const { value, deviation } = once(world.bars, `avwap:${from}`, () => anchoredVwap(world.bars, from));
      const i = Math.round(at) - from;
      const mean = value[i];
      if (mean === undefined) return null;
      const width = propOf<number>(drawing, 'deviations') * (deviation[i] ?? 0);
      return line === 'upper' ? mean + width : line === 'lower' ? mean - width : mean;
    }
    default:
      break;
  }
  if (b === undefined || second === undefined) return null;
  const start = Math.min(a.x, b.x);
  switch (drawing.kind) {
    case 'trendline':
    case 'info_line':
    case 'arrow':
      return through(a, b, { start: left(drawing.kind === 'trendline' && prop('extendLeft'), start) });
    case 'extended':
      return through(a, b, { start: Number.NEGATIVE_INFINITY });
    case 'ray':
      return through(a, b, { start: left(b.x < a.x, a.x) });
    case 'channel': {
      if (c === undefined || a.x === b.x) return null;
      const across = c.v - (a.v + ((b.v - a.v) * (c.x - a.x)) / (b.x - a.x));
      const shift = line === 'middle' ? across / 2 : line === 'upper' ? Math.max(0, across) : Math.min(0, across);
      return through(a, b, { shift, start: left(prop('extendLeft'), start) });
    }
    case 'regression': {
      const [from, to] = barSpan(world.barTimes, first.time, second.time);
      const fit = once(world.bars, `reg:${from}:${to}`, () => regressionOf(world.bars, from, to));
      if (fit === null) return null;
      const width = fit.deviation * propOf<number>(drawing, 'deviations');
      const offset = line === 'upper' ? width : line === 'lower' ? -width : 0;
      return through({ x: from, v: up(fit.start + offset) }, { x: to, v: up(fit.end + offset) });
    }
    case 'pitchfork': {
      if (c === undefined) return null;
      const variant = propOf<string>(drawing, 'variant');
      const half: Spot = { x: (a.x + b.x) / 2, v: (a.v + b.v) / 2 };
      const origin = variant === 'Schiff' ? { x: a.x, v: half.v } : variant === 'Modified Schiff' ? half : a;
      const target: Spot = { x: (b.x + c.x) / 2, v: (b.v + c.v) / 2 };
      if (target.x <= origin.x) return null;
      if (line === 'middle') return through(origin, target);
      const slope = (target.v - origin.v) / (target.x - origin.x);
      const arm = (p: Spot) => (at < p.x ? null : p.v + slope * (at - p.x));
      const [one, two] = [arm(b), arm(c)];
      if (one === null || two === null) return null;
      return down(line === 'upper' ? Math.max(one, two) : Math.min(one, two));
    }
    case 'fib': {
      const [from, to] = prop('reverse') ? [second, first] : [first, second];
      return flat(fibLevels(from, to, [Number(line.slice(LEVEL.length))])[0]?.price ?? Number.NaN, start);
    }
    case 'fib_ext':
      return c === undefined || third === undefined ? null : flat(third.price + (second.price - first.price) * Number(line.slice(LEVEL.length)), Math.min(b.x, c.x));
    case 'fib_fan':
    case 'gann_fan':
      return b.x <= a.x ? null : through(a, { x: b.x, v: a.v + (b.v - a.v) * Number(line.slice(LEVEL.length)) });
    case 'long_position':
    case 'short_position':
      return flat((line === 'entry' ? first : line === 'target' ? second : (third ?? first)).price, start);
    case 'rectangle':
    case 'price_range':
    case 'date_price_range':
      return at < start ? null : line === 'middle' ? down((a.v + b.v) / 2) : edge(line, first, second);
    case 'head_shoulders': {
      const [one, two] = [spots[2], spots[4]];
      return one === undefined || two === undefined ? null : through(one, two, { start });
    }
    default:
      return null;
  }
}

const edge = (line: string, a: Anchor, b: Anchor): number => (line === 'top' ? Math.max(a.price, b.price) : Math.min(a.price, b.price));
