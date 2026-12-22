/**
 * Drawings: what they are (anchored to time and price, so they survive zooming, timeframe
 * changes and panes of other timeframes), what of them can be changed, and their derived
 * figures. `shapes.ts` turns a drawing into what is painted and what the pointer can hit.
 */

import { PALETTE } from '../ui/palette.ts';

/** The drawing tools, grouped as the rail shows them. */
export const DRAWING_KINDS = [
  // Lines
  'trendline', 'ray', 'extended', 'info_line', 'arrow', 'hline', 'hray', 'vline', 'crossline',
  // Channels and pitchforks
  'channel', 'regression', 'pitchfork',
  // Fibonacci, Gann and cycles
  'fib', 'fib_ext', 'fib_fan', 'fib_time', 'gann_fan', 'cyclic',
  // Patterns
  'xabcd', 'abcd', 'head_shoulders', 'elliott_impulse', 'elliott_abc',
  // Forecasts and measures
  'long_position', 'short_position', 'price_range', 'date_range', 'date_price_range', 'avwap', 'vp_fixed',
  // Shapes and brushes
  'brush', 'highlighter', 'rectangle', 'ellipse', 'triangle', 'path', 'arrow_up', 'arrow_down',
  // Text
  'note', 'callout', 'price_label', 'flag',
] as const;
export type DrawingKind = (typeof DRAWING_KINDS)[number];

/**
 * What the chart's pointer does: draw one of the drawing kinds, or use a tool that leaves
 * nothing behind (`zoom` to a dragged time span, `ruler` to measure between two points).
 */
export type ChartTool = DrawingKind | 'zoom' | 'ruler';

/** Points a brush stroke keeps at most (older points are thinned out beyond this). */
export const MAX_BRUSH_POINTS = 512;
/** Points a path takes at most. */
export const MAX_PATH_POINTS = 64;
/** Pixels the pointer moves before a brush stroke takes another point. */
export const BRUSH_STEP_PX = 3;

/** Tool names for menus and the command palette. */
export const DRAWING_LABELS: Record<DrawingKind, string> = {
  trendline: 'Trend line',
  ray: 'Ray',
  extended: 'Extended line',
  info_line: 'Info line',
  arrow: 'Arrow',
  hline: 'Horizontal line',
  hray: 'Horizontal ray',
  vline: 'Vertical line',
  crossline: 'Cross line',
  channel: 'Parallel channel',
  regression: 'Regression trend',
  pitchfork: 'Pitchfork',
  fib: 'Fibonacci retracement',
  fib_ext: 'Fibonacci extension',
  fib_fan: 'Fibonacci fan',
  fib_time: 'Fibonacci time zones',
  gann_fan: 'Gann fan',
  cyclic: 'Cyclic lines',
  xabcd: 'XABCD pattern',
  abcd: 'ABCD pattern',
  head_shoulders: 'Head and shoulders',
  elliott_impulse: 'Elliott impulse wave',
  elliott_abc: 'Elliott correction wave',
  long_position: 'Long position',
  short_position: 'Short position',
  price_range: 'Price range',
  date_range: 'Date range',
  date_price_range: 'Date and price range',
  avwap: 'Anchored VWAP',
  vp_fixed: 'Fixed range volume profile',
  brush: 'Brush',
  highlighter: 'Highlighter',
  rectangle: 'Rectangle',
  ellipse: 'Ellipse',
  triangle: 'Triangle',
  path: 'Path',
  arrow_up: 'Arrow up',
  arrow_down: 'Arrow down',
  note: 'Annotation',
  callout: 'Callout',
  price_label: 'Price label',
  flag: 'Flag',
};

/** Labels of every chart tool. */
export const TOOL_LABELS: Record<ChartTool, string> = { ...DRAWING_LABELS, zoom: 'Zoom in', ruler: 'Measure' };

/**
 * Points a drawing is placed with. `free` follows the pointer while the button is down (brush);
 * `path` takes a point per click until a double click or Enter. Positions are placed with one
 * click and keep three points: entry, target and stop.
 */
export const ANCHOR_COUNT: Record<DrawingKind, number | 'free' | 'path'> = {
  trendline: 2,
  ray: 2,
  extended: 2,
  info_line: 2,
  arrow: 2,
  hline: 1,
  hray: 1,
  vline: 1,
  crossline: 1,
  channel: 3,
  regression: 2,
  pitchfork: 3,
  fib: 2,
  fib_ext: 3,
  fib_fan: 2,
  fib_time: 2,
  gann_fan: 2,
  cyclic: 2,
  xabcd: 5,
  abcd: 4,
  head_shoulders: 7,
  elliott_impulse: 6,
  elliott_abc: 4,
  long_position: 1,
  short_position: 1,
  price_range: 2,
  date_range: 2,
  date_price_range: 2,
  avwap: 1,
  vp_fixed: 2,
  brush: 'free',
  highlighter: 'free',
  rectangle: 2,
  ellipse: 2,
  triangle: 3,
  path: 'path',
  arrow_up: 1,
  arrow_down: 1,
  note: 1,
  callout: 2,
  price_label: 1,
  flag: 1,
};

/** Kinds that need text at once: the editor opens when they are placed. */
export const NEEDS_TEXT: readonly DrawingKind[] = ['note', 'callout'];
/** What a new drawing of those kinds says until the user writes something. */
export const PLACEHOLDER_TEXT = 'Note';

/** Points a stored drawing of `kind` may have, fewest and most. */
export function anchorBounds(kind: DrawingKind): [number, number] {
  const count = ANCHOR_COUNT[kind];
  if (count === 'free') return [1, MAX_BRUSH_POINTS];
  if (count === 'path') return [2, MAX_PATH_POINTS];
  return kind === 'long_position' || kind === 'short_position' ? [3, 3] : [count, count];
}

/** A point on the chart: epoch milliseconds and price. */
export interface Anchor {
  time: number;
  price: number;
}

export const LINE_DASHES = ['solid', 'dashed', 'dotted'] as const;
export type LineDash = (typeof LINE_DASHES)[number];

/** How a drawing looks. */
export interface DrawingStyle {
  color: string;
  width: 1 | 2 | 3 | 4;
  dash: LineDash;
  /** Opacity of the filled area, 0 to 0.6. */
  fill: number;
  /** Text size in pixels. */
  size: number;
}

export type PropValue = number | string | boolean;

/**
 * One drawing. `instrument` (`symbol@venue`) lets synchronized panes share it. `room` marks a
 * drawing of a multiplayer chart room: it lives in the room's shared document, not in this
 * browser's workspace. `style` and `props` hold only what the user changed.
 */
export interface Drawing {
  id: string;
  kind: DrawingKind;
  anchors: Anchor[];
  paneId: string;
  instrument: string;
  text?: string;
  room?: string;
  style?: Partial<DrawingStyle>;
  props?: Record<string, PropValue>;
  /** This one cannot be moved, whatever the workspace-wide lock says. */
  locked?: boolean;
  hidden?: boolean;
}

/** An option of a drawing kind, edited in its settings. */
export type PropSpec =
  | { name: string; label: string; type: 'toggle'; default: boolean }
  | { name: string; label: string; type: 'number'; default: number; min: number; max: number; step: number }
  | { name: string; label: string; type: 'choice'; default: string; options: readonly string[] }
  /** Numbers separated by spaces (Fibonacci levels). */
  | { name: string; label: string; type: 'ratios'; default: string };

const toggle = (name: string, label: string, on = false): PropSpec => ({ name, label, type: 'toggle', default: on });
const number = (name: string, label: string, value: number, min: number, max: number, step: number): PropSpec => ({ name, label, type: 'number', default: value, min, max, step });
const EXTEND = [toggle('extendLeft', 'Extend left'), toggle('extendRight', 'Extend right')];
const RISK = [number('account', 'Account size', 10_000, 1, 1e12, 100), number('risk', 'Risk, % of the account', 1, 0.01, 100, 0.25)];

/** Options of each kind beyond colour and line. */
export const KIND_PROPS: Partial<Record<DrawingKind, readonly PropSpec[]>> = {
  trendline: [...EXTEND, toggle('stats', 'Show price change and bars')],
  channel: [...EXTEND, toggle('middle', 'Middle line', true)],
  regression: [number('deviations', 'Standard deviations', 2, 0.1, 10, 0.1), toggle('extendRight', 'Extend right')],
  pitchfork: [{ name: 'variant', label: 'Kind', type: 'choice', default: 'Andrews', options: ['Andrews', 'Schiff', 'Modified Schiff'] }],
  fib: [{ name: 'levels', label: 'Levels', type: 'ratios', default: '0 0.236 0.382 0.5 0.618 0.786 1' }, toggle('reverse', 'Reverse'), toggle('extendRight', 'Extend right'), toggle('prices', 'Prices', true)],
  fib_ext: [{ name: 'levels', label: 'Levels', type: 'ratios', default: '0 0.382 0.618 1 1.272 1.618 2.618' }, toggle('extendRight', 'Extend right'), toggle('prices', 'Prices', true)],
  fib_fan: [{ name: 'levels', label: 'Levels', type: 'ratios', default: '0.236 0.382 0.5 0.618 0.786 1' }],
  long_position: RISK,
  short_position: RISK,
  avwap: [toggle('bands', 'Standard deviation bands'), number('deviations', 'Band width, deviations', 1, 0.1, 10, 0.1)],
  vp_fixed: [number('rows', 'Rows', 24, 4, 200, 1), number('area', 'Value area, %', 70, 10, 100, 1)],
  rectangle: [toggle('extendRight', 'Extend right'), toggle('middle', 'Middle line')],
  path: [toggle('closed', 'Close the shape'), toggle('arrowEnd', 'Arrow at the end', true)],
};

/** The value of an option: the user's, or the default of the kind. */
export function propOf<T extends PropValue>(drawing: Pick<Drawing, 'kind' | 'props'>, name: string): T {
  const spec = KIND_PROPS[drawing.kind]?.find((p) => p.name === name);
  const value = drawing.props?.[name];
  return (value !== undefined && spec !== undefined && typeof value === typeof spec.default ? value : spec?.default) as T;
}

/** The ratios written in a `ratios` option; nothing readable gives the default. */
export function ratiosOf(drawing: Pick<Drawing, 'kind' | 'props'>, name = 'levels'): number[] {
  const read = (text: string) => [...new Set(text.split(/[\s,;]+/).filter((x) => x !== '').map(Number))].filter((x) => Number.isFinite(x) && Math.abs(x) <= 1000).slice(0, 24).sort((x, y) => x - y);
  const own = read(propOf<string>(drawing, name));
  if (own.length > 0) return own;
  const spec = KIND_PROPS[drawing.kind]?.find((p) => p.name === name);
  return read(String(spec?.default ?? ''));
}

const BASE_STYLE: DrawingStyle = { color: PALETTE.mark, width: 2, dash: 'solid', fill: 0.12, size: 12 };
const KIND_STYLE: Partial<Record<DrawingKind, Partial<DrawingStyle>>> = {
  hline: { width: 1 },
  hray: { width: 1 },
  vline: { width: 1 },
  crossline: { width: 1 },
  cyclic: { width: 1 },
  fib: { width: 1, fill: 0.08, color: PALETTE.muted },
  fib_ext: { width: 1, fill: 0.08, color: PALETTE.muted },
  fib_fan: { width: 1, fill: 0.06, color: PALETTE.muted },
  fib_time: { width: 1, color: PALETTE.muted },
  gann_fan: { width: 1, fill: 0.05, color: PALETTE.muted },
  price_range: { width: 1, fill: 0.16 },
  date_range: { width: 1, fill: 0.14 },
  date_price_range: { width: 1, fill: 0.14 },
  long_position: { width: 1, fill: 0.18 },
  short_position: { width: 1, fill: 0.18 },
  avwap: { color: '#eba53a' },
  vp_fixed: { width: 1, fill: 0.4 },
  highlighter: { color: '#f0d35b', width: 4, fill: 0.3 },
  arrow_up: { color: PALETTE.up },
  arrow_down: { color: PALETTE.down },
  xabcd: { color: '#b388eb' },
  abcd: { color: '#b388eb' },
  head_shoulders: { color: '#b388eb' },
  elliott_impulse: { color: '#b388eb' },
  elliott_abc: { color: '#b388eb' },
  note: { width: 1 },
  callout: { width: 1 },
};

/** The look of a kind before the user changes it. */
export const defaultStyle = (kind: DrawingKind): DrawingStyle => ({ ...BASE_STYLE, ...KIND_STYLE[kind] });
/** The look of a drawing. */
export const styleOf = (drawing: Pick<Drawing, 'kind' | 'style'>): DrawingStyle => ({ ...defaultStyle(drawing.kind), ...drawing.style });

/** Kinds with an area to fill. */
export const FILLED: ReadonlySet<DrawingKind> = new Set([
  'channel', 'regression', 'pitchfork', 'fib', 'fib_ext', 'fib_fan', 'gann_fan', 'xabcd', 'head_shoulders', 'long_position', 'short_position', 'price_range', 'date_range', 'date_price_range',
  'vp_fixed', 'rectangle', 'ellipse', 'triangle', 'path', 'highlighter',
]);
/** Kinds that carry the user's text. */
export const WITH_TEXT: ReadonlySet<DrawingKind> = new Set(['trendline', 'ray', 'extended', 'arrow', 'hline', 'hray', 'vline', 'channel', 'rectangle', 'ellipse', 'triangle', 'arrow_up', 'arrow_down', 'note', 'callout', 'flag']);

/** Fibonacci retracement ratios. */
export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

/**
 * Retracement levels between the first point `a` and the second `b`: ratio 0 sits at `b`
 * (the end of the move) and 1 at `a` (its start).
 */
export function fibLevels(a: Anchor, b: Anchor, ratios: readonly number[] = FIB_RATIOS): { ratio: number; price: number }[] {
  return ratios.map((ratio) => ({ ratio, price: b.price + (a.price - b.price) * ratio }));
}

/** What a price range measures. */
export function priceRangeStats(a: Anchor, b: Anchor): { change: number; percent: number } {
  const change = b.price - a.price;
  return { change, percent: a.price === 0 ? Number.NaN : change / a.price };
}

/** Bars between two times (inclusive of the later bar) and the elapsed time. */
export function dateRangeStats(a: Anchor, b: Anchor, barTimes: readonly number[]): { bars: number; ms: number } {
  const [from, to] = a.time <= b.time ? [a.time, b.time] : [b.time, a.time];
  let bars = 0;
  for (const t of barTimes) if (t > from && t <= to) bars += 1;
  return { bars, ms: to - from };
}

/** The bar's open, high, low or close nearest to `price` (the drawing magnet). */
export function magnetPrice(price: number, bar: { open: number; high: number; low: number; close: number }): number {
  let best = bar.open;
  for (const p of [bar.high, bar.low, bar.close]) if (Math.abs(p - price) < Math.abs(best - price)) best = p;
  return best;
}

/**
 * Appends a brush point when the pointer moved at least {@link BRUSH_STEP_PX} from the last
 * one; past {@link MAX_BRUSH_POINTS} every other point is dropped (the first and newest stay).
 */
export function extendStroke(anchors: readonly Anchor[], points: readonly Point[], anchor: Anchor, p: Point): { anchors: Anchor[]; points: Point[] } {
  const last = points[points.length - 1];
  if (last !== undefined && Math.hypot(p.x - last.x, p.y - last.y) < BRUSH_STEP_PX) return { anchors: [...anchors], points: [...points] };
  let nextAnchors = [...anchors, anchor];
  let nextPoints = [...points, p];
  if (nextAnchors.length > MAX_BRUSH_POINTS) {
    nextAnchors = nextAnchors.filter((_, i) => i % 2 === 0 || i === nextAnchors.length - 1);
    nextPoints = nextPoints.filter((_, i) => i % 2 === 0 || i === nextPoints.length - 1);
  }
  return { anchors: nextAnchors, points: nextPoints };
}

/** `1d 4h`, `35m`: the largest two units of a duration. */
export function formatDuration(ms: number): string {
  const units: [string, number][] = [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
    ['s', 1_000],
  ];
  const parts: string[] = [];
  let rest = Math.abs(ms);
  for (const [unit, size] of units) {
    const n = Math.floor(rest / size);
    if (n > 0 || (parts.length === 0 && unit === 's')) parts.push(`${n}${unit}`);
    rest -= n * size;
    if (parts.length === 2) break;
  }
  return parts.join(' ');
}

/** A pixel position. */
export interface Point {
  x: number;
  y: number;
}

/** Distance from `p` to the segment `a`–`b`. */
export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length2 = dx * dx + dy * dy;
  const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Whether `kind` is a planned trade: entry, target and stop. */
export const isPosition = (kind: DrawingKind): kind is 'long_position' | 'short_position' => kind === 'long_position' || kind === 'short_position';

/** The points of a new position at `entry`: a stop `risk` away and a target at twice that. */
export function positionAnchors(kind: 'long_position' | 'short_position', entry: Anchor, risk: number, endTime: number): Anchor[] {
  const side = kind === 'long_position' ? 1 : -1;
  return [entry, { time: endTime, price: entry.price + side * 2 * risk }, { time: endTime, price: entry.price - side * risk }];
}

/** What a planned trade risks and could make, sized so that the stop costs `risk` percent of `account`. */
export function positionStats(drawing: Pick<Drawing, 'kind' | 'anchors' | 'props'>): { reward: number; risk: number; ratio: number; qty: number; gain: number; loss: number; rewardPercent: number; riskPercent: number } | null {
  const [entry, target, stop] = drawing.anchors;
  if (entry === undefined || target === undefined || stop === undefined) return null;
  const reward = Math.abs(target.price - entry.price);
  const risk = Math.abs(entry.price - stop.price);
  const loss = (propOf<number>(drawing, 'account') * propOf<number>(drawing, 'risk')) / 100;
  const qty = risk > 0 ? loss / risk : 0;
  const base = Math.abs(entry.price);
  return { reward, risk, ratio: risk > 0 ? reward / risk : 0, qty, gain: qty * reward, loss, rewardPercent: base > 0 ? (reward / base) * 100 : 0, riskPercent: base > 0 ? (risk / base) * 100 : 0 };
}

/**
 * `drawing` moved by a time and price offset (every anchor), or one anchor moved to `to`. The
 * target and the stop of a position keep their side of the entry and end at the same time.
 */
export function moveDrawing(drawing: Drawing, anchor: number | null, delta: Anchor, to: Anchor): Drawing {
  if (anchor === null) return { ...drawing, anchors: drawing.anchors.map((a) => ({ time: a.time + delta.time, price: a.price + delta.price })) };
  if (!isPosition(drawing.kind)) return { ...drawing, anchors: drawing.anchors.map((a, i) => (i === anchor ? to : a)) };
  const [entry, target, stop] = drawing.anchors;
  if (entry === undefined || target === undefined || stop === undefined) return drawing;
  if (anchor === 0) return { ...drawing, anchors: [to, target, stop] };
  const side = (drawing.kind === 'long_position' ? 1 : -1) * (anchor === 1 ? 1 : -1);
  const price = side > 0 ? Math.max(to.price, entry.price) : Math.min(to.price, entry.price);
  return { ...drawing, anchors: [entry, { time: to.time, price: anchor === 1 ? price : target.price }, { time: to.time, price: anchor === 2 ? price : stop.price }] };
}

/**
 * Converts between bar times and the chart's logical index, so anchors can sit between bars
 * and in the empty space after the last one (extrapolated at `stepMs` per bar).
 */
export class TimeIndex {
  constructor(
    private readonly times: readonly number[],
    private readonly stepMs: number,
  ) {}

  /** Logical (fractional) bar index of `time`. */
  toLogical(time: number): number | null {
    const n = this.times.length;
    const first = this.times[0];
    const last = this.times[n - 1];
    if (first === undefined || last === undefined) return null;
    if (time <= first) return (time - first) / this.stepMs;
    if (time >= last) return n - 1 + (time - last) / this.stepMs;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if ((this.times[mid] ?? 0) <= time) lo = mid;
      else hi = mid;
    }
    const t0 = this.times[lo] ?? 0;
    const t1 = this.times[hi] ?? t0;
    return lo + (t1 === t0 ? 0 : (time - t0) / (t1 - t0));
  }

  /** Time of a logical index. */
  toTime(logical: number): number | null {
    const n = this.times.length;
    const first = this.times[0];
    const last = this.times[n - 1];
    if (first === undefined || last === undefined) return null;
    if (logical <= 0) return first + logical * this.stepMs;
    if (logical >= n - 1) return last + (logical - (n - 1)) * this.stepMs;
    const i = Math.floor(logical);
    const t0 = this.times[i] ?? first;
    const t1 = this.times[i + 1] ?? t0;
    return t0 + (logical - i) * (t1 - t0);
  }
}
