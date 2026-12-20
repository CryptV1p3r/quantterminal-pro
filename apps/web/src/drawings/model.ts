/**
 * Drawings: what they are (anchored to time and price, so they survive zooming, timeframe
 * changes and panes of other timeframes), their derived figures, and hit testing in pixels.
 */

/** The drawing tools. */
export const DRAWING_KINDS = ['trendline', 'hline', 'vline', 'fib', 'price_range', 'date_range', 'note', 'brush'] as const;
export type DrawingKind = (typeof DRAWING_KINDS)[number];

/**
 * What the chart's pointer does: draw one of the drawing kinds, or use a tool that leaves
 * nothing behind (`zoom` to a dragged time span, `ruler` to measure between two points).
 */
export type ChartTool = DrawingKind | 'zoom' | 'ruler';

/** Points a brush stroke keeps at most (older points are thinned out beyond this). */
export const MAX_BRUSH_POINTS = 512;
/** Pixels the pointer moves before a brush stroke takes another point. */
export const BRUSH_STEP_PX = 3;

/** Tool names for menus and the command palette. */
export const DRAWING_LABELS: Record<DrawingKind, string> = {
  trendline: 'Trend line',
  hline: 'Horizontal line',
  vline: 'Vertical line',
  fib: 'Fibonacci retracement',
  price_range: 'Price range',
  date_range: 'Date range',
  note: 'Annotation',
  brush: 'Brush',
};

/** Labels of every chart tool. */
export const TOOL_LABELS: Record<ChartTool, string> = { ...DRAWING_LABELS, zoom: 'Zoom in', ruler: 'Measure' };

/** Points a drawing needs; `free` follows the pointer while the button is down (brush). */
export const ANCHOR_COUNT: Record<DrawingKind, 1 | 2 | 'free'> = {
  trendline: 2,
  hline: 1,
  vline: 1,
  fib: 2,
  price_range: 2,
  date_range: 2,
  note: 1,
  brush: 'free',
};

/** A point on the chart: epoch milliseconds and price. */
export interface Anchor {
  time: number;
  price: number;
}

/**
 * One drawing. `instrument` (`symbol@venue`) lets synchronized panes share it. `room` marks a
 * drawing of a multiplayer chart room: it lives in the room's shared document, not in this
 * browser's workspace.
 */
export interface Drawing {
  id: string;
  kind: DrawingKind;
  anchors: Anchor[];
  paneId: string;
  instrument: string;
  text?: string;
  room?: string;
}

/** Fibonacci retracement ratios. */
export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

/**
 * Retracement levels between the first point `a` and the second `b`: ratio 0 sits at `b`
 * (the end of the move) and 1 at `a` (its start).
 */
export function fibLevels(a: Anchor, b: Anchor): { ratio: number; price: number }[] {
  return FIB_RATIOS.map((ratio) => ({ ratio, price: b.price + (a.price - b.price) * ratio }));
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

/** A drawing in pixels, as the renderer places it (`null` coordinates are off the visible scale). */
export interface Placed {
  drawing: Drawing;
  points: Point[];
  /** Y of each Fibonacci level, for `fib`. */
  levels?: number[];
  /** Note box, for `note`. */
  box?: { x: number; y: number; width: number; height: number };
}

/** What a pointer hit: the drawing, and the anchor handle when it was on one. */
export interface Hit {
  id: string;
  anchor: number | null;
}

/** Pixels within which a pointer hits a line or handle. */
export const HIT_TOLERANCE = 6;

function hitsShape(placed: Placed, p: Point, tolerance: number): boolean {
  const [a, b] = placed.points;
  if (a === undefined) return false;
  switch (placed.drawing.kind) {
    case 'trendline':
      return b !== undefined && distanceToSegment(p, a, b) <= tolerance;
    case 'hline':
      return Math.abs(p.y - a.y) <= tolerance;
    case 'vline':
      return Math.abs(p.x - a.x) <= tolerance;
    case 'fib': {
      if (b === undefined) return false;
      const [left, right] = a.x <= b.x ? [a.x, b.x] : [b.x, a.x];
      if (p.x < left - tolerance || p.x > right + tolerance) return false;
      return (placed.levels ?? []).some((y) => Math.abs(p.y - y) <= tolerance);
    }
    case 'price_range':
    case 'date_range': {
      if (b === undefined) return false;
      const [left, right] = a.x <= b.x ? [a.x, b.x] : [b.x, a.x];
      const [top, bottom] = a.y <= b.y ? [a.y, b.y] : [b.y, a.y];
      return p.x >= left - tolerance && p.x <= right + tolerance && p.y >= top - tolerance && p.y <= bottom + tolerance;
    }
    case 'note': {
      const box = placed.box;
      if (box === undefined) return Math.hypot(p.x - a.x, p.y - a.y) <= tolerance;
      return p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height;
    }
    case 'brush': {
      for (let i = 1; i < placed.points.length; i += 1) {
        const from = placed.points[i - 1];
        const to = placed.points[i];
        if (from !== undefined && to !== undefined && distanceToSegment(p, from, to) <= tolerance) return true;
      }
      return placed.points.length === 1 && Math.hypot(p.x - a.x, p.y - a.y) <= tolerance;
    }
  }
}

/**
 * The topmost drawing under `p` (later drawings are drawn on top), preferring an anchor handle
 * of the selected drawing so a point can be dragged on its own.
 */
export function hitTest(placed: readonly Placed[], p: Point, selectedId: string | null, tolerance = HIT_TOLERANCE): Hit | null {
  const selected = placed.find((d) => d.drawing.id === selectedId);
  // A brush stroke moves as a whole: its points are not handles.
  if (selected !== undefined && selected.drawing.kind !== 'brush') {
    const anchor = selected.points.findIndex((q) => Math.hypot(p.x - q.x, p.y - q.y) <= tolerance + 2);
    if (anchor >= 0) return { id: selected.drawing.id, anchor };
  }
  for (let i = placed.length - 1; i >= 0; i -= 1) {
    const d = placed[i];
    if (d !== undefined && hitsShape(d, p, tolerance)) return { id: d.drawing.id, anchor: null };
  }
  return null;
}

/** `drawing` moved by a time and price offset (every anchor), or one anchor moved to `to`. */
export function moveDrawing(drawing: Drawing, anchor: number | null, delta: Anchor, to: Anchor): Drawing {
  if (anchor !== null) {
    return { ...drawing, anchors: drawing.anchors.map((a, i) => (i === anchor ? to : a)) };
  }
  return { ...drawing, anchors: drawing.anchors.map((a) => ({ time: a.time + delta.time, price: a.price + delta.price })) };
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
