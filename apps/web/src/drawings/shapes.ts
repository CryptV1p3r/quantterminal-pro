/**
 * What each drawing looks like on a chart: a pure function from a drawing and the chart's
 * coordinates to lines, polygons, ellipses and labels. The painter draws exactly these shapes
 * and the pointer hits exactly these shapes, so what can be seen can be clicked.
 */

import type { VolumeProfile } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import { alpha, PALETTE } from '../ui/palette.ts';
import {
  dateRangeStats,
  distanceToSegment,
  fibLevels,
  formatDuration,
  positionStats,
  priceRangeStats,
  propOf,
  ratiosOf,
  styleOf,
  type Anchor,
  type Drawing,
  type DrawingStyle,
  type LineDash,
  type Point,
} from './model.ts';

/** The chart a drawing is placed on. */
export interface ShapeWorld {
  width: number;
  height: number;
  /** Pixel x of a time and of a bar index, y of a price. */
  x: (time: number) => number;
  xAt: (index: number) => number;
  y: (price: number) => number;
  price: (value: number) => string;
  measure: (text: string, size: number) => number;
  bars: readonly NormalizedBar[];
  barTimes: readonly number[];
  /** First and last bar index on screen. */
  visible: readonly [number, number];
  profile: ((bars: readonly NormalizedBar[], rows: number, area: number) => VolumeProfile) | null;
}

export type Shape =
  | { type: 'line'; points: Point[]; color: string; width: number; dash?: LineDash; arrow?: boolean; silent?: boolean }
  /** `inside`: the area can be clicked, not only its edge. */
  | { type: 'polygon'; points: Point[]; fill: string | null; color?: string; width?: number; dash?: LineDash; inside?: boolean; silent?: boolean }
  | { type: 'ellipse'; x: number; y: number; rx: number; ry: number; fill: string; color: string; width: number; dash: LineDash }
  | { type: 'text'; x: number; y: number; text: string; color: string; size: number; align: 'left' | 'center' | 'right'; base: 'top' | 'middle' | 'bottom'; box?: string; border?: string; silent?: boolean };

export interface PlacedDrawing {
  drawing: Drawing;
  shapes: Shape[];
  /** Where the anchor handles sit, one per anchor. */
  handles: Point[];
}

const LABEL_BOX = alpha(PALETTE.panel, 0.88);
/** Shades of Fibonacci and fan levels, in order. */
const LEVEL_COLORS = [PALETTE.muted, '#f23645', '#f7a02b', '#b9c95a', '#22ab94', '#4dc4c9', '#5ab0f2', '#8b9cf5', '#b388eb', '#f08ab4'] as const;
const levelColor = (i: number): string => LEVEL_COLORS[i % LEVEL_COLORS.length] ?? PALETTE.muted;
/** The lines of a Gann fan: price for time against the line through the second point. */
export const GANN_SHARES: readonly (readonly [number, string])[] = [[8, '8/1'], [4, '4/1'], [3, '3/1'], [2, '2/1'], [1, '1/1'], [1 / 2, '1/2'], [1 / 3, '1/3'], [1 / 4, '1/4'], [1 / 8, '1/8']];
const sign = (x: number) => (x > 0 ? '+' : x < 0 ? '−' : '');

/** The line through `a` and `b`, carried on past either end as far as any screen reaches. */
export function extendLine(a: Point, b: Point, left: boolean, right: boolean): [Point, Point] {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  if (length === 0) return [a, b];
  const reach = 20_000 / length;
  const along = (t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  // "Left" is where time runs out, whichever way the line was drawn.
  const forward = b.x >= a.x;
  const [before, after] = forward ? [left, right] : [right, left];
  return [before ? along(-reach) : a, after ? along(1 + reach) : b];
}

/** Least-squares line through the closes from `from` to `to` (bar indexes) and the deviation around it. */
export function regressionOf(bars: readonly NormalizedBar[], from: number, to: number): { start: number; end: number; deviation: number } | null {
  const n = to - from + 1;
  if (n < 2) return null;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    const close = bars[from + i]?.close ?? 0;
    sx += i;
    sy += close;
    sxx += i * i;
    sxy += i * close;
  }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const start = (sy - slope * sx) / n;
  let squares = 0;
  for (let i = 0; i < n; i += 1) squares += ((bars[from + i]?.close ?? 0) - (start + slope * i)) ** 2;
  return { start, end: start + slope * (n - 1), deviation: Math.sqrt(squares / n) };
}

/** Volume-weighted average price of every bar from `from` on, with the volume-weighted deviation. */
export function anchoredVwap(bars: readonly NormalizedBar[], from: number): { value: Float64Array; deviation: Float64Array } {
  const value = new Float64Array(Math.max(0, bars.length - from));
  const deviation = new Float64Array(value.length);
  let volume = 0;
  let traded = 0;
  let squares = 0;
  for (let i = 0; i < value.length; i += 1) {
    const bar = bars[from + i];
    if (bar === undefined) break;
    const typical = (bar.high + bar.low + bar.close) / 3;
    volume += bar.volume;
    traded += typical * bar.volume;
    squares += typical * typical * bar.volume;
    const mean = volume > 0 ? traded / volume : typical;
    value[i] = mean;
    deviation[i] = volume > 0 ? Math.sqrt(Math.max(0, squares / volume - mean * mean)) : 0;
  }
  return { value, deviation };
}

/** Results that depend only on the bars and the anchors, kept while the bars stay the same. */
const memo = new WeakMap<readonly NormalizedBar[], Map<string, unknown>>();
export function once<T>(bars: readonly NormalizedBar[], key: string, make: () => T): T {
  let known = memo.get(bars);
  if (known === undefined) {
    known = new Map();
    memo.set(bars, known);
  }
  if (!known.has(key)) known.set(key, make());
  return known.get(key) as T;
}

/** Bars from the one holding `a` to the one holding `b`, in time order. */
export function barSpan(times: readonly number[], a: number, b: number): [number, number] {
  const at = (t: number) => {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((times[mid] ?? 0) <= t) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - 1);
  };
  const [from, to] = a <= b ? [a, b] : [b, a];
  return [at(from), at(to)];
}

const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const rect = (x0: number, y0: number, x1: number, y1: number): Point[] => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

/** Places `drawing` on the chart; `null` while it cannot be placed. */
export function placeDrawing(drawing: Drawing, world: ShapeWorld): PlacedDrawing | null {
  const points = drawing.anchors.map((a) => ({ x: world.x(a.time), y: world.y(a.price) }));
  if (points.length === 0 || points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;
  const builder = new Builder(drawing, points, world);
  return { drawing, shapes: builder.build(), handles: builder.handles };
}

class Builder {
  readonly handles: Point[];
  private readonly shapes: Shape[] = [];
  private readonly style: DrawingStyle;

  constructor(
    private readonly drawing: Drawing,
    private readonly points: readonly Point[],
    private readonly world: ShapeWorld,
  ) {
    this.handles = [...points];
    this.style = styleOf(drawing);
  }

  build(): Shape[] {
    const { drawing, points } = this;
    const [a, b, c, d] = points;
    const { width, height } = this.world;
    if (a === undefined) return this.shapes;
    switch (drawing.kind) {
      case 'hline':
        this.line([{ x: 0, y: a.y }, { x: width, y: a.y }]);
        this.caption({ x: width - 8, y: a.y - 3 }, 'right');
        return this.shapes;
      case 'hray':
        this.line([a, { x: Math.max(width, a.x), y: a.y }]);
        this.caption({ x: a.x + 6, y: a.y - 3 }, 'left');
        return this.shapes;
      case 'vline':
        this.line([{ x: a.x, y: 0 }, { x: a.x, y: height }]);
        this.caption({ x: a.x + 6, y: height - 8 }, 'left');
        return this.shapes;
      case 'crossline':
        this.line([{ x: 0, y: a.y }, { x: width, y: a.y }]);
        this.line([{ x: a.x, y: 0 }, { x: a.x, y: height }]);
        return this.shapes;
      case 'avwap':
        return this.avwap();
      case 'arrow_up':
      case 'arrow_down':
        return this.arrowMark(a, drawing.kind === 'arrow_up');
      case 'note':
        this.box(a, drawing.text ?? '', { left: true });
        return this.shapes;
      case 'price_label':
        return this.priceLabel(a);
      case 'flag':
        this.line([a, { x: a.x, y: a.y - 26 }]);
        this.polygon([{ x: a.x, y: a.y - 26 }, { x: a.x + 15, y: a.y - 21 }, { x: a.x, y: a.y - 15 }], this.style.color, { edge: false, inside: true });
        if ((drawing.text ?? '') !== '') this.text(drawing.text ?? '', a.x + 19, a.y - 21, { align: 'left', base: 'middle' });
        return this.shapes;
      case 'brush':
        if (points.length === 1) this.line([a, a]);
        else this.line(points);
        return this.shapes;
      case 'highlighter':
        this.shapes.push({ type: 'line', points: points.length === 1 ? [a, a] : [...points], color: alpha(this.style.color, this.style.fill), width: this.style.width * 5 });
        return this.shapes;
      default:
        break;
    }
    if (b === undefined) return this.shapes;
    // A drawing still being placed shows the points it has.
    if (points.length < (this.needs() ?? 0)) {
      this.line(points);
      return this.shapes;
    }
    switch (drawing.kind) {
      case 'trendline':
      case 'ray':
      case 'extended':
      case 'arrow':
      case 'info_line': {
        const left = drawing.kind === 'extended' || (drawing.kind === 'trendline' && this.prop('extendLeft'));
        const right = drawing.kind === 'extended' || (drawing.kind === 'trendline' && this.prop('extendRight'));
        const ends = drawing.kind === 'ray' ? rayEnds(a, b) : extendLine(a, b, left, right);
        this.line(ends, drawing.kind === 'arrow');
        if (drawing.kind === 'info_line' || (drawing.kind === 'trendline' && this.prop('stats'))) this.stats(a, b);
        this.caption({ x: mid(a, b).x, y: mid(a, b).y - 6 }, 'center');
        return this.shapes;
      }
      case 'channel':
        return c === undefined ? this.shapes : this.channel(a, b, c);
      case 'regression':
        return this.regression();
      case 'pitchfork':
        return c === undefined ? this.shapes : this.pitchfork(a, b, c);
      case 'fib':
        return this.fib(a, b);
      case 'fib_ext':
        return c === undefined ? this.shapes : this.fibExtension(a, b, c);
      case 'fib_fan':
        return this.fan(a, b, ratiosOf(drawing).map((r) => [r, String(r)]));
      case 'gann_fan':
        return this.fan(a, b, GANN_SHARES);
      case 'fib_time':
        return this.verticals(a, [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89].map((n) => [a.x + (b.x - a.x) * n, String(n)]), b);
      case 'cyclic': {
        const step = b.x - a.x;
        const count = Math.abs(step) < 2 ? 1 : Math.min(500, Math.ceil(Math.abs((step > 0 ? width - a.x : a.x) / step)) + 1);
        return this.verticals(a, Array.from({ length: Math.max(2, count) }, (_, k) => [a.x + step * k, '']), b);
      }
      case 'xabcd':
        return this.harmonic(points);
      case 'abcd':
        if (c === undefined || d === undefined) return this.shapes;
        this.line(points);
        this.ratio(a, c, b, this.leg(2, 1) / this.leg(1, 0));
        this.ratio(b, d, c, this.leg(3, 2) / this.leg(2, 1));
        this.tags(['A', 'B', 'C', 'D']);
        return this.shapes;
      case 'head_shoulders':
        return this.headAndShoulders(points);
      case 'elliott_impulse':
        this.line(points);
        this.tags(['0', '1', '2', '3', '4', '5']);
        return this.shapes;
      case 'elliott_abc':
        this.line(points);
        this.tags(['0', 'A', 'B', 'C']);
        return this.shapes;
      case 'long_position':
      case 'short_position':
        return c === undefined ? this.shapes : this.position(a, b, c);
      case 'price_range':
      case 'date_range':
      case 'date_price_range':
        return this.range(a, b);
      case 'vp_fixed':
        return this.profile(a, b);
      case 'rectangle': {
        const right = this.prop('extendRight') ? Math.max(width, a.x, b.x) : Math.max(a.x, b.x);
        const left = Math.min(a.x, b.x);
        this.polygon(rect(left, a.y, right, b.y), this.fill(), { inside: true });
        if (this.prop('middle')) this.line([{ x: left, y: (a.y + b.y) / 2 }, { x: right, y: (a.y + b.y) / 2 }], false, 'dashed');
        this.caption({ x: (left + right) / 2, y: (a.y + b.y) / 2 + this.style.size / 2 }, 'center');
        return this.shapes;
      }
      case 'ellipse': {
        const { color, dash, width: w } = this.style;
        this.shapes.push({ type: 'ellipse', x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, rx: Math.abs(b.x - a.x) / 2, ry: Math.abs(b.y - a.y) / 2, fill: this.fill(), color, width: w, dash });
        this.caption({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 + this.style.size / 2 }, 'center');
        return this.shapes;
      }
      case 'triangle':
        this.polygon([...points], this.fill(), { inside: true });
        this.caption({ x: points.reduce((s, p) => s + p.x, 0) / points.length, y: points.reduce((s, p) => s + p.y, 0) / points.length + this.style.size / 2 }, 'center');
        return this.shapes;
      case 'path':
        if (this.prop('closed') && points.length > 2) this.polygon([...points], this.fill(), { inside: true });
        else this.line(points, this.prop('arrowEnd'));
        return this.shapes;
      case 'callout': {
        this.line([a, b]);
        this.box(b, drawing.text ?? '', {});
        return this.shapes;
      }
      default:
        return this.shapes;
    }
  }

  /** Points without which only the path so far is drawn. */
  private needs(): number | null {
    const counts: Partial<Record<Drawing['kind'], number>> = { channel: 3, pitchfork: 3, fib_ext: 3, triangle: 3, xabcd: 5, abcd: 4, head_shoulders: 7, elliott_impulse: 6, elliott_abc: 4, long_position: 3, short_position: 3 };
    return counts[this.drawing.kind] ?? null;
  }

  private prop(name: string): boolean {
    return propOf<boolean>(this.drawing, name);
  }

  private fill(color = this.style.color): string {
    return alpha(color, this.style.fill);
  }

  private anchor(i: number): Anchor {
    return this.drawing.anchors[i] ?? { time: 0, price: 0 };
  }

  private line(points: readonly Point[], arrow = false, dash: LineDash = this.style.dash, color = this.style.color, silent = false): void {
    this.shapes.push({ type: 'line', points: [...points], color, width: this.style.width, dash, ...(arrow ? { arrow } : {}), ...(silent ? { silent } : {}) });
  }

  private polygon(points: Point[], fill: string | null, { edge = true, inside = false, silent = false }: { edge?: boolean; inside?: boolean; silent?: boolean } = {}): void {
    this.shapes.push({ type: 'polygon', points, fill, ...(edge ? { color: this.style.color, width: this.style.width, dash: this.style.dash } : {}), inside, silent });
  }

  private text(text: string, x: number, y: number, more: { align?: 'left' | 'center' | 'right'; base?: 'top' | 'middle' | 'bottom'; color?: string; box?: string; border?: string; size?: number; silent?: boolean } = {}): void {
    const { align = 'center', base = 'middle', color = this.style.color, size = this.style.size, box, border, silent = false } = more;
    this.shapes.push({ type: 'text', x, y, text, color, size, align, base, silent, ...(box === undefined ? {} : { box }), ...(border === undefined ? {} : { border }) });
  }

  /** A figure in a dark box, readable over candles. */
  private figure(text: string, x: number, y: number, color: string = this.style.color, align: 'left' | 'center' | 'right' = 'center'): void {
    this.text(text, x, y, { color, align, box: LABEL_BOX, size: 11, silent: true });
  }

  /** The user's own text beside a line. */
  private caption(at: Point, align: 'left' | 'center' | 'right'): void {
    const text = this.drawing.text ?? '';
    if (text !== '') this.text(text, at.x, at.y, { align, base: 'bottom' });
  }

  /** Text in a bordered box: above and right of the point for a note, above it for a callout. */
  private box(at: Point, text: string, { left = false }: { left?: boolean }): void {
    const lines = text === '' ? ' ' : text;
    this.text(lines, left ? at.x + 6 : at.x, left ? at.y - 10 : at.y - 17, { align: left ? 'left' : 'center', color: PALETTE.ink, box: alpha(PALETTE.raised, 0.95), border: this.style.color });
  }

  private tags(names: readonly string[]): void {
    this.points.forEach((p, i) => {
      const name = names[i];
      if (name === undefined || name === '') return;
      const before = this.points[i - 1] ?? this.points[i + 1] ?? p;
      this.text(name, p.x, p.y + (p.y <= before.y ? -14 : 14), { silent: true });
    });
  }

  /** Price change, percent, bars, time and angle of a line. */
  private stats(a: Point, b: Point): void {
    const [from, to] = [this.anchor(0), this.anchor(1)];
    const price = priceRangeStats(from, to);
    const span = dateRangeStats(from, to, this.world.barTimes);
    const angle = (Math.atan2(a.y - b.y, Math.abs(b.x - a.x)) * 180) / Math.PI;
    const at = b.x >= a.x ? b : a;
    this.figure(this.change(price), at.x + 10, at.y - 9, PALETTE.ink, 'left');
    this.figure(`${span.bars} bars, ${formatDuration(span.ms)}, ${angle.toFixed(1)}°`, at.x + 10, at.y + 10, PALETTE.muted, 'left');
  }

  private change({ change, percent }: { change: number; percent: number }): string {
    return `${sign(change)}${this.world.price(Math.abs(change))} (${sign(change)}${Math.abs(percent * 100).toFixed(2)}%)`;
  }

  private channel(a: Point, b: Point, c: Point): Shape[] {
    // The third point says how far the parallel lies, wherever along the channel it was put.
    const slope = b.x === a.x ? 0 : (b.y - a.y) / (b.x - a.x);
    const shift = c.y - (a.y + slope * (c.x - a.x));
    const down = (p: Point, by = shift): Point => ({ x: p.x, y: p.y + by });
    const [from, to] = extendLine(a, b, this.prop('extendLeft'), this.prop('extendRight'));
    this.polygon([from, to, down(to), down(from)], this.fill(), { edge: false, silent: true });
    this.line([from, to]);
    this.line([down(from), down(to)]);
    if (this.prop('middle')) this.line([down(from, shift / 2), down(to, shift / 2)], false, 'dashed');
    this.caption({ x: mid(a, b).x, y: mid(a, b).y - 6 }, 'center');
    return this.shapes;
  }

  private regression(): Shape[] {
    const { bars, barTimes, xAt, y } = this.world;
    const [from, to] = barSpan(barTimes, this.anchor(0).time, this.anchor(1).time);
    const fit = once(bars, `reg:${from}:${to}`, () => regressionOf(bars, from, to));
    if (fit === null) return this.shapes;
    const width = fit.deviation * propOf<number>(this.drawing, 'deviations');
    const at = (offset: number): [Point, Point] => extendLine({ x: xAt(from), y: y(fit.start + offset) }, { x: xAt(to), y: y(fit.end + offset) }, false, this.prop('extendRight'));
    const [middle, upper, lower] = [at(0), at(width), at(-width)];
    this.polygon([...upper, ...[...middle].reverse()], alpha(PALETTE.up, this.style.fill), { edge: false, silent: true });
    this.polygon([...middle, ...[...lower].reverse()], alpha(PALETTE.down, this.style.fill), { edge: false, silent: true });
    this.line(upper);
    this.line(lower);
    this.line(middle, false, 'dashed');
    const swapped = this.anchor(0).time > this.anchor(1).time;
    const ends = [{ x: xAt(from), y: y(fit.start) }, { x: xAt(to), y: y(fit.end) }];
    this.handles.splice(0, 2, ...(swapped ? ends.reverse() : ends));
    return this.shapes;
  }

  private pitchfork(a: Point, b: Point, c: Point): Shape[] {
    const variant = propOf<string>(this.drawing, 'variant');
    const start = variant === 'Schiff' ? { x: a.x, y: (a.y + b.y) / 2 } : variant === 'Modified Schiff' ? mid(a, b) : a;
    const target = mid(b, c);
    const run = { x: target.x - start.x, y: target.y - start.y };
    const ray = (p: Point): [Point, Point] => rayEnds(p, { x: p.x + run.x, y: p.y + run.y });
    const [one, two] = [ray(b), ray(c)];
    this.polygon([...one, ...[...two].reverse()], this.fill(), { edge: false, silent: true });
    this.line([b, c]);
    if (start !== a) this.line([a, start], false, 'dashed');
    this.line(rayEnds(start, target));
    this.line(one);
    this.line(two);
    return this.shapes;
  }

  private levels(levels: readonly { ratio: number; price: number }[], left: number, right: number): void {
    const { y, price, measure } = this.world;
    const own = this.drawing.style?.color;
    levels.forEach((level, i) => {
      const color = own ?? levelColor(i);
      const at = y(level.price);
      const next = levels[i + 1];
      if (next !== undefined) this.polygon(rect(left, at, right, y(next.price)), alpha(own ?? levelColor(i + 1), this.style.fill), { edge: false, silent: true });
      this.line([{ x: left, y: at }, { x: right, y: at }], false, this.style.dash, color);
      const text = this.prop('prices') ? `${level.ratio} (${price(level.price)})` : String(level.ratio);
      // Beside the levels, where no candle runs through it; inside when the chart ends first.
      const outside = left - 6 - measure(text, 11) > 0;
      this.text(text, outside ? left - 6 : left + 5, outside ? at : at - 1, { align: outside ? 'right' : 'left', base: outside ? 'middle' : 'bottom', color, size: 11, silent: true });
    });
  }

  private fib(a: Point, b: Point): Shape[] {
    const [from, to] = this.prop('reverse') ? [this.anchor(1), this.anchor(0)] : [this.anchor(0), this.anchor(1)];
    const right = this.prop('extendRight') ? Math.max(this.world.width, a.x, b.x) : Math.max(a.x, b.x);
    this.levels(fibLevels(from, to, ratiosOf(this.drawing)), Math.min(a.x, b.x), right);
    this.line([a, b], false, 'dashed');
    return this.shapes;
  }

  private fibExtension(a: Point, b: Point, c: Point): Shape[] {
    const [p0, p1, p2] = [this.anchor(0), this.anchor(1), this.anchor(2)];
    const levels = ratiosOf(this.drawing).map((ratio) => ({ ratio, price: p2.price + (p1.price - p0.price) * ratio }));
    const left = Math.min(b.x, c.x);
    const right = this.prop('extendRight') ? Math.max(this.world.width, c.x) : Math.max(b.x, c.x) + Math.max(60, Math.abs(b.x - a.x));
    this.levels(levels, left, right);
    this.line([a, b, c], false, 'dashed');
    return this.shapes;
  }

  /** Rays from `a` through points above and below `b` at the given shares of the move. */
  private fan(a: Point, b: Point, slopes: readonly (readonly [number, string])[]): Shape[] {
    const own = this.drawing.style?.color;
    const ends = slopes.map(([share]) => rayEnds(a, { x: b.x, y: a.y + (b.y - a.y) * share }));
    slopes.forEach(([share, name], i) => {
      const color = own ?? levelColor(i);
      const [, far] = ends[i] ?? [a, b];
      const next = ends[i + 1];
      if (next !== undefined) this.polygon([a, far, next[1]], alpha(color, this.style.fill), { edge: false, silent: true });
      this.line([a, far], false, this.style.dash, color);
      this.text(name, b.x + 5, a.y + (b.y - a.y) * share, { align: 'left', color, size: 11, silent: true });
    });
    return this.shapes;
  }

  private verticals(a: Point, lines: readonly (readonly [number, string])[], b: Point): Shape[] {
    const { width, height } = this.world;
    for (const [x, name] of lines) {
      if (x < -1 || x > width + 1) continue;
      this.line([{ x, y: 0 }, { x, y: height }]);
      if (name !== '') this.text(name, x + 5, height - 10, { align: 'left', size: 11, silent: true });
    }
    this.line([a, b], false, 'dashed');
    return this.shapes;
  }

  /** How far apart in price two anchors are. */
  private leg(i: number, j: number): number {
    return Math.abs(this.anchor(i).price - this.anchor(j).price);
  }

  /** A dashed line between two points of a pattern with the retracement it marks. */
  private ratio(from: Point, to: Point, near: Point, value: number): void {
    this.line([from, to], false, 'dashed', alpha(this.style.color, 0.7), true);
    if (!Number.isFinite(value)) return;
    const at = mid(from, to);
    this.figure(value.toFixed(3), at.x, at.y + (at.y >= near.y ? 9 : -9));
  }

  private harmonic(points: readonly Point[]): Shape[] {
    const [x, a, b, c, d] = points;
    if (x === undefined || a === undefined || b === undefined || c === undefined || d === undefined) return this.shapes;
    this.polygon([x, a, b], this.fill(), { edge: false, silent: true });
    this.polygon([b, c, d], this.fill(), { edge: false, silent: true });
    this.line(points);
    this.ratio(x, b, a, this.leg(2, 1) / this.leg(1, 0));
    this.ratio(a, c, b, this.leg(3, 2) / this.leg(2, 1));
    this.ratio(b, d, c, this.leg(4, 3) / this.leg(3, 2));
    this.ratio(x, d, a, this.leg(4, 1) / this.leg(1, 0));
    this.tags(['X', 'A', 'B', 'C', 'D']);
    return this.shapes;
  }

  private headAndShoulders(points: readonly Point[]): Shape[] {
    const [start, left, one, head, two, right, end] = points;
    if (start === undefined || left === undefined || one === undefined || head === undefined || two === undefined || right === undefined || end === undefined) return this.shapes;
    const slope = two.x === one.x ? 0 : (two.y - one.y) / (two.x - one.x);
    const neck = (x: number): Point => ({ x, y: one.y + slope * (x - one.x) });
    for (const [p, q, r] of [[neck(start.x), left, one], [one, head, two], [two, right, neck(end.x)]] as const) this.polygon([p, q, r], this.fill(), { edge: false, silent: true });
    this.line(points);
    this.line([neck(start.x), neck(end.x)], false, 'dashed');
    this.tags(['', 'Left shoulder', '', 'Head', '', 'Right shoulder', '']);
    return this.shapes;
  }

  private position(entry: Point, target: Point, stop: Point): Shape[] {
    const stats = positionStats(this.drawing);
    if (stats === null) return this.shapes;
    const { price } = this.world;
    const [left, right] = [Math.min(entry.x, target.x), Math.max(entry.x, target.x)];
    const [up, down] = [PALETTE.up, PALETTE.down];
    const { fill } = this.style;
    this.polygon(rect(left, entry.y, right, target.y), alpha(up, fill), { edge: false, inside: true });
    this.polygon(rect(left, entry.y, right, stop.y), alpha(down, fill), { edge: false, inside: true });
    this.shapes.push({ type: 'line', points: [{ x: left, y: entry.y }, { x: right, y: entry.y }], color: PALETTE.muted, width: 1 });
    const middle = (left + right) / 2;
    const away = (from: Point) => (from.y <= entry.y ? -12 : 12);
    const [aTarget, aStop] = [this.anchor(1), this.anchor(2)];
    const amount = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: 2 });
    const badge = (text: string, y: number, color: string) => this.text(text, middle, y, { color: PALETTE.canvas, box: color, size: 11, silent: true });
    badge(`Target ${price(aTarget.price)} (${stats.rewardPercent.toFixed(2)}%), gain ${amount(stats.gain)}`, target.y + away(target), up);
    badge(`Stop ${price(aStop.price)} (${stats.riskPercent.toFixed(2)}%), loss ${amount(stats.loss)}`, stop.y + away(stop), down);
    this.text(`Quantity ${stats.qty.toLocaleString('en-US', { maximumSignificantDigits: 5 })}, reward to risk ${stats.ratio.toFixed(2)}`, left + 12, entry.y, { align: 'left', color: PALETTE.ink, box: alpha(PALETTE.raised, 0.95), size: 11, silent: true });
    return this.shapes;
  }

  private range(a: Point, b: Point): Shape[] {
    const kind = this.drawing.kind;
    const [from, to] = [this.anchor(0), this.anchor(1)];
    const price = priceRangeStats(from, to);
    const span = dateRangeStats(from, to, this.world.barTimes);
    const [left, right] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
    const tone = kind === 'price_range' && this.drawing.style?.color === undefined ? (price.change >= 0 ? PALETTE.up : PALETTE.down) : this.style.color;
    this.polygon(rect(left, a.y, right, b.y), this.fill(tone), { edge: false, inside: true });
    const middle = mid(a, b);
    if (kind !== 'date_range') {
      for (const y of [a.y, b.y]) this.line([{ x: left, y }, { x: right, y }], false, this.style.dash, tone);
      this.line([{ x: middle.x, y: a.y }, { x: middle.x, y: b.y }], true, 'solid', tone);
    }
    if (kind !== 'price_range') {
      for (const x of [left, right]) this.line([{ x, y: a.y }, { x, y: b.y }], false, this.style.dash, tone);
      this.line([{ x: a.x, y: middle.y }, { x: b.x, y: middle.y }], true, 'solid', tone);
    }
    let volume = 0;
    if (kind !== 'price_range') {
      const [first, last] = barSpan(this.world.barTimes, from.time, to.time);
      for (let i = first + 1; i <= last; i += 1) volume += this.world.bars[i]?.volume ?? 0;
    }
    const lines = [
      ...(kind === 'date_range' ? [] : [this.change(price)]),
      ...(kind === 'price_range' ? [] : [`${span.bars} bars, ${formatDuration(span.ms)}`, `Volume ${volume.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 2 })}`]),
    ];
    // Past the end of the measured move, so it never hides what was measured.
    const falling = b.y > a.y;
    lines.forEach((line, i) => this.figure(line, middle.x, falling ? Math.max(a.y, b.y) + 13 + i * 17 : Math.min(a.y, b.y) - 13 - (lines.length - 1 - i) * 17, i === 0 ? tone : PALETTE.muted));
    return this.shapes;
  }

  private avwap(): Shape[] {
    const { bars, barTimes, visible, xAt, y } = this.world;
    const [from] = barSpan(barTimes, this.anchor(0).time, this.anchor(0).time);
    if (bars.length === 0) return this.shapes;
    const { value, deviation } = once(bars, `avwap:${from}`, () => anchoredVwap(bars, from));
    const first = Math.max(from, visible[0]);
    const last = Math.min(bars.length - 1, visible[1]);
    const trace = (k: number): Point[] => {
      const points: Point[] = [];
      for (let i = first; i <= last; i += 1) points.push({ x: xAt(i), y: y((value[i - from] ?? 0) + k * (deviation[i - from] ?? 0)) });
      return points;
    };
    if (last >= first) {
      if (this.prop('bands')) {
        const k = propOf<number>(this.drawing, 'deviations');
        const [upper, lower] = [trace(k), trace(-k)];
        this.polygon([...upper, ...[...lower].reverse()], this.fill(), { edge: false, silent: true });
        this.shapes.push({ type: 'line', points: upper, color: alpha(this.style.color, 0.6), width: 1 }, { type: 'line', points: lower, color: alpha(this.style.color, 0.6), width: 1 });
      }
      this.line(trace(0));
    }
    this.handles[0] = { x: xAt(from), y: y(value[0] ?? 0) };
    return this.shapes;
  }

  private profile(a: Point, b: Point): Shape[] {
    const { bars, barTimes, y } = this.world;
    const [left, right] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
    const { color, fill } = this.style;
    const [from, to] = barSpan(barTimes, this.anchor(0).time, this.anchor(1).time);
    const rows = Math.round(propOf<number>(this.drawing, 'rows'));
    const area = propOf<number>(this.drawing, 'area') / 100;
    const make = this.world.profile;
    const result = make === null || bars.length === 0 ? null : once(bars, `vp:${from}:${to}:${rows}:${area}`, () => make(bars.slice(from, to + 1), rows, area));
    if (result === null || !(result.top > result.bottom)) return this.shapes;
    const { row_volumes: volumes, bottom, top } = result;
    const height = (top - bottom) / volumes.length;
    const most = Math.max(...volumes, 0);
    this.polygon(rect(left, y(top), right, y(bottom)), alpha(color, 0.05), { edge: false, inside: true });
    volumes.forEach((volume, i) => {
      if (volume <= 0 || most <= 0) return;
      const inArea = i >= result.value_area_low_row && i <= result.value_area_high_row;
      const [y0, y1] = [y(bottom + (i + 1) * height), y(bottom + i * height)];
      this.polygon(rect(left, y0 + 0.5, left + ((right - left) * 0.45 * volume) / most, y1 - 0.5), alpha(color, inArea ? fill : fill * 0.45), { edge: false, silent: true });
    });
    const poc = y(bottom + (result.poc_row + 0.5) * height);
    this.shapes.push({ type: 'line', points: [{ x: left, y: poc }, { x: right, y: poc }], color: PALETTE.warn, width: 1.5 });
    for (const x of [left, right]) this.line([{ x, y: y(top) }, { x, y: y(bottom) }], false, 'dashed', alpha(color, 0.5));
    const middle = (y(top) + y(bottom)) / 2;
    this.handles[0] = { x: a.x, y: middle };
    this.handles[1] = { x: b.x, y: middle };
    return this.shapes;
  }

  private arrowMark(a: Point, up: boolean): Shape[] {
    const s = up ? 1 : -1;
    const tip = a.y + s * 4;
    const outline: Point[] = [[0, 0], [7, 8], [3, 8], [3, 18], [-3, 18], [-3, 8], [-7, 8]].map(([x, y]) => ({ x: a.x + (x ?? 0), y: tip + s * (y ?? 0) }));
    this.polygon(outline, this.style.color, { edge: false, inside: true });
    const text = this.drawing.text ?? '';
    if (text !== '') this.text(text, a.x, tip + s * 28, {});
    return this.shapes;
  }

  private priceLabel(a: Point): Shape[] {
    const text = this.world.price(this.anchor(0).price);
    const width = this.world.measure(text, this.style.size) + 12;
    this.polygon([a, { x: a.x + 8, y: a.y - 10 }, { x: a.x + 14, y: a.y - 10 }], this.style.color, { edge: false, silent: true });
    this.text(text, a.x + 6 + width / 2, a.y - 20, { color: PALETTE.canvas, box: this.style.color });
    return this.shapes;
  }
}

/** From `a` through `b` and on. */
function rayEnds(a: Point, b: Point): [Point, Point] {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  if (length === 0) return [a, b];
  const reach = Math.max(1, 20_000 / length);
  return [a, { x: a.x + (b.x - a.x) * reach, y: a.y + (b.y - a.y) * reach }];
}

/** The box of a text shape, padding included. */
export function textBox(shape: Extract<Shape, { type: 'text' }>, measure: ShapeWorld['measure']): { x: number; y: number; width: number; height: number } {
  const pad = shape.box === undefined ? 0 : 6;
  const lines = shape.text.split('\n');
  const width = Math.max(...lines.map((line) => measure(line, shape.size))) + pad * 2;
  const height = lines.length * shape.size * 1.35 + (shape.box === undefined ? 0 : 5);
  const x = shape.align === 'left' ? shape.x - pad : shape.align === 'right' ? shape.x - width + pad : shape.x - width / 2;
  const y = shape.base === 'top' ? shape.y : shape.base === 'bottom' ? shape.y - height : shape.y - height / 2;
  return { x, y, width, height };
}

function insidePolygon(p: Point, points: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [a, b] = [points[i], points[j]];
    if (a === undefined || b === undefined) continue;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function hitsShape(shape: Shape, p: Point, tolerance: number, measure: ShapeWorld['measure']): boolean {
  if (shape.type === 'ellipse') {
    if (shape.rx < 1 || shape.ry < 1) return false;
    return ((p.x - shape.x) / (shape.rx + tolerance)) ** 2 + ((p.y - shape.y) / (shape.ry + tolerance)) ** 2 <= 1;
  }
  if (shape.silent === true) return false;
  if (shape.type === 'text') {
    const box = textBox(shape, measure);
    return p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height;
  }
  const { points } = shape;
  if (shape.type === 'polygon' && shape.inside === true && insidePolygon(p, points)) return true;
  const reach = Math.max(tolerance, (shape.width ?? 1) / 2);
  const closed = shape.type === 'polygon' ? points.length : points.length - 1;
  if (points.length === 1 && points[0] !== undefined) return Math.hypot(p.x - points[0].x, p.y - points[0].y) <= reach;
  for (let i = 0; i < closed; i += 1) {
    const [a, b] = [points[i], points[(i + 1) % points.length]];
    if (a !== undefined && b !== undefined && distanceToSegment(p, a, b) <= reach) return true;
  }
  return false;
}

/** What a pointer hit: the drawing, and the anchor handle when it was on one. */
export interface Hit {
  id: string;
  anchor: number | null;
}

/** Pixels within which a pointer hits a line or handle. */
export const HIT_TOLERANCE = 6;

/** Brush strokes move as a whole: their points are not handles. */
const strokes = (kind: Drawing['kind']) => kind === 'brush' || kind === 'highlighter';

/**
 * The topmost drawing under `p` (later drawings are drawn on top), preferring an anchor handle
 * of the selected drawing so a point can be dragged on its own.
 */
export function hitTest(placed: readonly PlacedDrawing[], p: Point, selectedId: string | null, measure: ShapeWorld['measure'] = (text, size) => text.length * size * 0.6, tolerance = HIT_TOLERANCE): Hit | null {
  const selected = placed.find((d) => d.drawing.id === selectedId);
  if (selected !== undefined && !strokes(selected.drawing.kind)) {
    // Two points can be closer to each other than a finger is wide: the nearest one is meant.
    let [anchor, distance] = [-1, tolerance + 2];
    selected.handles.forEach((q, i) => {
      const away = Math.hypot(p.x - q.x, p.y - q.y);
      if (away <= distance && (anchor < 0 || away < distance)) [anchor, distance] = [i, away];
    });
    if (anchor >= 0) return { id: selected.drawing.id, anchor };
  }
  for (let i = placed.length - 1; i >= 0; i -= 1) {
    const d = placed[i];
    if (d !== undefined && d.shapes.some((shape) => hitsShape(shape, p, tolerance, measure))) return { id: d.drawing.id, anchor: null };
  }
  return null;
}

/** Handles worth drawing: every anchor, or the two ends of a stroke. */
export function visibleHandles(placed: PlacedDrawing): Point[] {
  if (!strokes(placed.drawing.kind)) return placed.handles;
  const [first, last] = [placed.handles[0], placed.handles.at(-1)];
  return [first, last].filter((p) => p !== undefined);
}

