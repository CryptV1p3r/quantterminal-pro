/** Paints the plots of a script: lines, areas, columns, shapes, arrows, candles, levels, fills and backgrounds. */

import { candlestickWidth } from '@tradingview/lwc-toolkit/dimensions/candles';

import { PALETTE } from '../ui/palette.ts';
import { FLAT_MARKS, LABEL_TYPE, bubbleBox, dashes, markSize, paintBubble, paintMark, polygon, seen, setText, snap, snapLine, writeText, type Ctx, type Frame } from './canvas.ts';
import { css, onPrice, paintAt, type ArrowPlot, type CandlePlot, type FillPlot, type LevelPlot, type LinePlot, type Paint, type PlotView, type ScriptScene, type ShapePlot, type TintPlot } from './scene.ts';

/** How the chart draws its own bars, for the scripts that colour them. */
export type BarStyle = 'candle' | 'hollow' | 'bar';

/** Bars of a plot that are on screen, first and last. */
function reach(plot: PlotView, count: number, f: Frame): [number, number] {
  const oldest = plot.last === Number.POSITIVE_INFINITY ? 0 : count - plot.last;
  return [Math.max(0, oldest, f.first - plot.offset), Math.min(count - 1, f.last - plot.offset)];
}

/** Neighbouring bars of one colour, as one piece. */
function runs(paint: Paint, first: number, last: number, visit: (color: number, from: number, to: number) => void): void {
  if (typeof paint === 'number') {
    if (seen(paint) && first <= last) visit(paint, first, last);
    return;
  }
  let from = first;
  for (let i = first; i <= last; i += 1) {
    const color = paint[i] ?? 0;
    if (i < last && paint[i + 1] === color) continue;
    if (seen(color)) visit(color, from, i);
    from = i + 1;
  }
}

/**
 * A path along points from left to right. Where many bars share a pixel it keeps the lowest and
 * the highest of them, so 25,000 bars cost what the screen is wide.
 */
class Trace {
  private column = Number.NaN;
  private low = 0;
  private high = 0;
  private at = 0;

  constructor(
    private readonly ctx: Ctx,
    private readonly dense: boolean,
  ) {}

  move(x: number, y: number): void {
    this.settle();
    this.ctx.moveTo(x, y);
    this.column = Number.NaN;
  }

  line(x: number, y: number): void {
    if (!this.dense) {
      this.ctx.lineTo(x, y);
      return;
    }
    const column = Math.round(x * 2);
    if (column === this.column) {
      if (y < this.low) this.low = y;
      if (y > this.high) this.high = y;
      this.at = y;
      return;
    }
    this.settle();
    this.column = column;
    this.low = this.high = this.at = y;
  }

  settle(): void {
    if (Number.isNaN(this.column)) return;
    const x = this.column / 2;
    this.ctx.lineTo(x, this.low);
    if (this.high !== this.low) this.ctx.lineTo(x, this.high);
    if (this.at !== this.high) this.ctx.lineTo(x, this.at);
    this.column = Number.NaN;
  }
}

const breaks = (style: LinePlot['style']): boolean => style === 'linebr' || style === 'areabr' || style === 'steplinebr';
const steps = (style: LinePlot['style']): boolean => style === 'stepline' || style === 'steplinebr' || style === 'stepline_diamond';

/** Calls `visit` for each piece of a line between two bars with a value: from one to the next, in the colour of the second. */
function pieces(plot: LinePlot, count: number, f: Frame, visit: (color: number, x0: number, y0: number, x1: number, y1: number) => void): void {
  const { values, offset } = plot;
  let [first, last] = reach(plot, count, f);
  if (first > last) return;
  // A line that goes on past the edge of the screen starts at the value before it.
  const oldest = plot.last === Number.POSITIVE_INFINITY ? 0 : Math.max(0, count - plot.last);
  if (!breaks(plot.style)) {
    while (first > oldest && !Number.isFinite(values[first] ?? Number.NaN)) first -= 1;
    while (last < count - 1 && !Number.isFinite(values[last] ?? Number.NaN)) last += 1;
  }
  let [x0, y0] = [Number.NaN, Number.NaN];
  for (let i = first; i <= last; i += 1) {
    const value = values[i] ?? Number.NaN;
    if (!Number.isFinite(value)) {
      if (breaks(plot.style)) y0 = Number.NaN;
      continue;
    }
    const [x1, y1] = [f.x(i + offset), f.y(value)];
    if (!Number.isNaN(y0)) visit(paintAt(plot.color, i), x0, y0, x1, y1);
    [x0, y0] = [x1, y1];
  }
}

function strokeLine(plot: LinePlot, count: number, f: Frame): void {
  const { ctx } = f;
  const stepped = steps(plot.style);
  const trace = new Trace(ctx, f.spacing < 0.5);
  let color = 0;
  let [endX, endY] = [Number.NaN, Number.NaN];
  const flush = () => {
    if (color === 0) return;
    trace.settle();
    ctx.strokeStyle = css(color);
    ctx.stroke();
    color = 0;
  };
  ctx.lineWidth = plot.width;
  ctx.lineJoin = 'round';
  ctx.lineCap = plot.dash === 'dotted' ? 'butt' : 'round';
  ctx.setLineDash(dashes(plot.dash, plot.width));
  pieces(plot, count, f, (next, x0, y0, x1, y1) => {
    if (!seen(next)) {
      flush();
      return;
    }
    if (next !== color) {
      flush();
      color = next;
      ctx.beginPath();
      trace.move(x0, y0);
    } else if (x0 !== endX || y0 !== endY) trace.move(x0, y0);
    if (stepped) trace.line(x1, y0);
    trace.line(x1, y1);
    [endX, endY] = [x1, y1];
  });
  flush();
  ctx.setLineDash([]);
  ctx.lineCap = 'butt';
}

function fillArea(plot: LinePlot, count: number, f: Frame): void {
  const { ctx } = f;
  const base = Math.min(Math.max(f.y(plot.base), -10), f.height + 10);
  let color = 0;
  let end = Number.NaN;
  const trace = new Trace(ctx, f.spacing < 0.5);
  const flush = () => {
    if (color === 0) return;
    trace.settle();
    ctx.lineTo(end, base);
    ctx.closePath();
    ctx.fillStyle = css(color);
    ctx.fill();
    color = 0;
  };
  pieces(plot, count, f, (next, x0, y0, x1, y1) => {
    if (next !== color || x0 !== end) {
      flush();
      if (!seen(next)) return;
      color = next;
      ctx.beginPath();
      ctx.moveTo(x0, base);
      ctx.lineTo(x0, y0);
    }
    trace.line(x1, y1);
    end = x1;
  });
  flush();
}

function fillColumns(plot: LinePlot, count: number, f: Frame): void {
  const { ctx, ratio } = f;
  const [first, last] = reach(plot, count, f);
  const base = snap(Math.min(Math.max(f.y(plot.base), -10), f.height + 10), ratio);
  const wide = plot.style === 'columns' ? f.spacing * 0.72 : Math.min(plot.width, Math.max(f.spacing * 0.8, 1 / ratio));
  const width = Math.max(1, Math.round(wide * ratio)) / ratio;
  let color = 0;
  // Of the columns that share a pixel the longest is seen.
  let [x, y, tint] = [Number.NaN, base, 0];
  const paint = () => {
    if (Number.isNaN(x)) return;
    if (tint !== color) ctx.fillStyle = css((color = tint));
    const height = Math.abs(y - base);
    ctx.fillRect(x, Math.min(y, base), width, Math.max(height, 1 / ratio));
  };
  for (let i = first; i <= last; i += 1) {
    const value = plot.values[i] ?? Number.NaN;
    const next = paintAt(plot.color, i);
    if (!Number.isFinite(value) || !seen(next)) continue;
    const at = snap(f.x(i + plot.offset) - width / 2, ratio);
    const top = f.y(value);
    if (at === x && Math.abs(top - base) <= Math.abs(y - base)) continue;
    if (at !== x) paint();
    [x, y, tint] = [at, top, next];
  }
  paint();
}

function paintDots(plot: LinePlot, count: number, f: Frame): void {
  const { ctx } = f;
  const [first, last] = reach(plot, count, f);
  const size = plot.style === 'cross' ? 4 + plot.width * 2 : 2 + plot.width * 1.5;
  let color = 0;
  for (let i = first; i <= last; i += 1) {
    const value = plot.values[i] ?? Number.NaN;
    const next = paintAt(plot.color, i);
    if (!Number.isFinite(value) || !seen(next)) continue;
    if (next !== color) ctx.fillStyle = css((color = next));
    paintMark(ctx, plot.style === 'cross' ? 'cross' : 'circle', f.x(i + plot.offset), f.y(value), size);
  }
}

/** A diamond on every bar where a stepped line changes its level. */
function paintDiamonds(plot: LinePlot, count: number, f: Frame): void {
  const { ctx } = f;
  const [first, last] = reach(plot, count, f);
  for (let i = first; i <= last; i += 1) {
    const value = plot.values[i] ?? Number.NaN;
    const color = paintAt(plot.color, i);
    if (!Number.isFinite(value) || !seen(color) || value === plot.values[i - 1]) continue;
    ctx.fillStyle = css(color);
    paintMark(ctx, 'diamond', f.x(i + plot.offset), f.y(value), 5 + plot.width);
  }
}

function paintLine(plot: LinePlot, count: number, f: Frame): void {
  const { ctx } = f;
  switch (plot.style) {
    case 'histogram':
    case 'columns':
      fillColumns(plot, count, f);
      break;
    case 'area':
    case 'areabr':
      fillArea(plot, count, f);
      strokeLine(plot, count, f);
      break;
    case 'circles':
    case 'cross':
      if (plot.join) strokeLine({ ...plot, style: 'linebr', width: 1 }, count, f);
      paintDots(plot, count, f);
      break;
    case 'stepline_diamond':
      strokeLine(plot, count, f);
      paintDiamonds(plot, count, f);
      break;
    default:
      strokeLine(plot, count, f);
  }
  if (!plot.track) return;
  const value = plot.values.findLast((v) => Number.isFinite(v));
  const color = newest(plot.color);
  if (value === undefined || !seen(color)) return;
  ctx.strokeStyle = css(color);
  ctx.lineWidth = 1;
  ctx.setLineDash([1, 3]);
  const y = snapLine(f.y(value), 1, f.ratio);
  ctx.beginPath();
  ctx.moveTo(0, y);
  ctx.lineTo(f.width, y);
  ctx.stroke();
  ctx.setLineDash([]);
}

function newest(paint: Paint): number {
  if (typeof paint === 'number') return paint;
  return paint.findLast((c) => c !== 0) ?? 0;
}

function paintLevel(plot: LevelPlot, f: Frame): void {
  if (!Number.isFinite(plot.price) || !seen(plot.color)) return;
  const { ctx } = f;
  const y = snapLine(f.y(plot.price), plot.width, f.ratio);
  ctx.strokeStyle = css(plot.color);
  ctx.lineWidth = plot.width;
  ctx.setLineDash(dashes(plot.dash, plot.width));
  ctx.beginPath();
  ctx.moveTo(0, y);
  ctx.lineTo(f.width, y);
  ctx.stroke();
  ctx.setLineDash([]);
}

function paintBackground(plot: TintPlot, count: number, f: Frame): void {
  const { ctx, ratio } = f;
  const [first, last] = reach(plot, count, f);
  runs(plot.color, first, last, (color, from, to) => {
    const left = snap(f.x(from + plot.offset - 0.5), ratio);
    ctx.fillStyle = css(color);
    ctx.fillRect(left, 0, snap(f.x(to + plot.offset + 0.5), ratio) - left, f.height);
  });
}

/** How much room marks have taken above and below each bar, so that several stand on each other. */
export interface Stacks {
  above: Map<number, number>;
  below: Map<number, number>;
}

const GAP = 4;

function paintShapes(plot: ShapePlot, count: number, f: Frame, stacks: Stacks): void {
  const { ctx } = f;
  const [first, last] = reach(plot, count, f);
  const size = markSize(plot.size, f.spacing);
  const type = { size: LABEL_TYPE[plot.size === 'auto' ? 'small' : plot.size], mono: false, format: 0 };
  const label = plot.char === null && !FLAT_MARKS.has(plot.shape);
  const text = plot.text === '' ? null : setText(plot.text, type);
  // A character is as tall as its type, which is a little larger than what is seen of it.
  const char = plot.char === null ? null : setText(plot.char, { ...type, size: Math.max(8, size * 1.15) });
  const pointer = plot.shape === 'labelup' ? 'up' : 'down';
  const bubble = { width: Math.max(size, (text?.width ?? 0) + 8), height: text === null ? size : text.height + 4 };
  const markHeight = label ? bubble.height + 5 : (char?.height ?? size);
  const height = markHeight + (label || text === null ? 0 : text.height);
  for (let i = first; i <= last; i += 1) {
    const value = plot.values[i] ?? Number.NaN;
    if (!Number.isFinite(value)) continue;
    const color = paintAt(plot.color, i);
    const bar = i + plot.offset;
    const x = f.x(bar);
    // The top of everything the plot puts on this bar.
    let top: number;
    let textFirst = false;
    if (plot.location === 'absolute') top = label ? (pointer === 'down' ? f.y(value) - markHeight : f.y(value)) : f.y(value) - markHeight / 2;
    else if (plot.location === 'top' || plot.location === 'bottom') top = plot.location === 'top' ? 6 : f.height - 6 - height;
    else {
      const prices = f.bar(bar);
      if (prices === null) continue;
      const above = plot.location === 'abovebar';
      const taken = (above ? stacks.above : stacks.below).get(bar) ?? GAP;
      top = above ? f.y(prices.high) - taken - height : f.y(prices.low) + taken;
      textFirst = above;
      (above ? stacks.above : stacks.below).set(bar, taken + height + 2);
    }
    const ink = paintAt(plot.textColor, i);
    if (label) {
      const box = bubbleBox(pointer, x, pointer === 'down' ? top + markHeight : top, bubble.width, bubble.height, 5);
      if (seen(color)) {
        ctx.fillStyle = css(color);
        paintBubble(ctx, pointer, box, { x, y: pointer === 'down' ? top + markHeight : top });
      }
      if (text === null) continue;
      ctx.fillStyle = ink === 0 ? PALETTE.ink : css(ink);
      writeText(ctx, text, box.x, box.y + 2, box.width, 'center', f.height);
      continue;
    }
    const markTop = textFirst && text !== null ? top + text.height : top;
    if (seen(color)) {
      ctx.fillStyle = css(color);
      if (char === null) paintMark(ctx, plot.shape, x, markTop + size / 2, size);
      else writeText(ctx, char, x - char.width / 2, markTop, char.width, 'center', f.height);
    }
    const tint = ink === 0 ? color : ink;
    if (text === null || !seen(tint)) continue;
    ctx.fillStyle = css(tint);
    writeText(ctx, text, x - text.width / 2, textFirst ? top : markTop + markHeight, text.width, 'center', f.height);
  }
}

function paintArrows(plot: ArrowPlot, count: number, f: Frame): void {
  const { ctx } = f;
  const [first, last] = reach(plot, count, f);
  let peak = 0;
  for (let i = first; i <= last; i += 1) peak = Math.max(peak, Math.abs(plot.values[i] || 0));
  if (peak === 0) return;
  const half = Math.min(Math.max(f.spacing * 0.35, 2), 10);
  for (let i = first; i <= last; i += 1) {
    const value = plot.values[i] ?? Number.NaN;
    const up = value > 0;
    const color = paintAt(up ? plot.up : plot.down, i);
    const prices = Number.isFinite(value) && value !== 0 && seen(color) ? f.bar(i + plot.offset) : null;
    if (prices === null) continue;
    const length = plot.shortest + (plot.longest - plot.shortest) * (Math.abs(value) / peak);
    const x = f.x(i + plot.offset);
    // The tip points at the bar.
    const tip = up ? f.y(prices.low) + GAP : f.y(prices.high) - GAP;
    const s = up ? 1 : -1;
    const head = Math.min(length, half * 1.4);
    ctx.fillStyle = css(color);
    ctx.beginPath();
    polygon(ctx, [[x, tip], [x + half, tip + head * s], [x + half * 0.4, tip + head * s], [x + half * 0.4, tip + length * s], [x - half * 0.4, tip + length * s], [x - half * 0.4, tip + head * s], [x - half, tip + head * s]]);
    ctx.fill();
  }
}

interface CandleColors {
  body: number;
  wick: number;
  border: number;
}

/** Paints one bar the way the chart paints its own, on the same device pixels. */
function paintBar(f: Frame, x: number, [open, high, low, close]: readonly [number, number, number, number], { body, wick, border }: CandleColors, style: BarStyle): void {
  const { ctx, ratio } = f;
  const wide = candlestickWidth(f.spacing, ratio);
  const thin = Math.max(1, Math.floor(ratio));
  const middle = Math.round(x * ratio);
  const rect = (left: number, top: number, width: number, height: number) => ctx.fillRect(left / ratio, top / ratio, width / ratio, height / ratio);
  const [o, h, l, c] = [open, high, low, close].map((price) => Math.round(f.y(price) * ratio)) as [number, number, number, number];
  const [top, bottom] = [Math.min(o, c), Math.max(o, c)];
  if (style === 'bar') {
    if (!seen(body)) return;
    ctx.fillStyle = css(body);
    const stem = middle - Math.floor(thin / 2);
    rect(stem, h, thin, Math.max(l - h, thin));
    const arm = Math.max(1, Math.floor(wide / 2));
    rect(stem - arm, o - Math.floor(thin / 2), arm, thin);
    rect(stem + thin, c - Math.floor(thin / 2), arm, thin);
    return;
  }
  const left = middle - Math.floor(wide / 2);
  if (seen(wick)) {
    ctx.fillStyle = css(wick);
    const stem = middle - Math.floor(thin / 2);
    rect(stem, h, thin, top - h);
    rect(stem, bottom, thin, l - bottom);
  }
  const height = Math.max(bottom - top, thin);
  const framed = wide > thin * 2;
  if (seen(body) && style === 'candle') {
    ctx.fillStyle = css(body);
    rect(left, top, wide, height);
  }
  if (!seen(border) || (!framed && style === 'candle')) return;
  ctx.fillStyle = css(border);
  if (!framed || height <= thin * 2) {
    rect(left, top, wide, height);
    return;
  }
  rect(left, top, wide, thin);
  rect(left, top + height - thin, wide, thin);
  rect(left, top + thin, thin, height - thin * 2);
  rect(left + wide - thin, top + thin, thin, height - thin * 2);
}

function paintCandles(plot: CandlePlot, count: number, f: Frame): void {
  const [first, last] = reach(plot, count, f);
  for (let i = first; i <= last; i += 1) {
    const prices = plot.prices.map((values) => values[i] ?? Number.NaN);
    if (prices.length !== 4 || !prices.every(Number.isFinite)) continue;
    const body = paintAt(plot.color, i);
    const wick = paintAt(plot.wick, i);
    paintBar(f, f.x(i + plot.offset), prices as [number, number, number, number], { body, wick: wick === 0 ? body : wick, border: paintAt(plot.border, i) || body }, plot.kind);
  }
}

/** `color` as it looks on the chart, without letting through the bar it is painted over. */
function solid(color: number): number {
  const back = Number.parseInt(PALETTE.panel.slice(1), 16);
  const a = (color & 255) / 255;
  const channel = (shift: number) => Math.round(((color >>> (shift + 8)) & 255) * a + ((back >> shift) & 255) * (1 - a));
  return ((channel(16) << 24) | (channel(8) << 16) | (channel(0) << 8) | 255) >>> 0;
}

/** Paints the chart's own bars over in the script's colours. */
function paintBarColors(plot: TintPlot, count: number, f: Frame, style: BarStyle): void {
  const [first, last] = reach(plot, count, f);
  for (let i = first; i <= last; i += 1) {
    const color = paintAt(plot.color, i);
    const prices = seen(color) ? f.bar(i + plot.offset) : null;
    if (prices === null) continue;
    const body = solid(color);
    const { open, high, low, close } = prices;
    paintBar(f, f.x(i + plot.offset), [open, high, low, close], { body, wick: body, border: body }, style === 'hollow' && close < open ? 'candle' : style);
  }
}

/** A fill's edge: the height of a plot on each bar, or of a level. */
function edge(plot: PlotView | undefined, f: Frame): { y: (i: number) => number; offset: number; level: boolean; stepped: boolean } | null {
  if (plot?.kind === 'level') {
    const y = f.y(plot.price);
    return { y: () => y, offset: 0, level: true, stepped: false };
  }
  if (plot?.kind !== 'line') return null;
  const { values } = plot;
  return { y: (i) => { const value = values[i] ?? Number.NaN; return Number.isFinite(value) ? f.y(value) : Number.NaN; }, offset: plot.offset, level: false, stepped: steps(plot.style) };
}

function paintFill(plot: FillPlot, plots: readonly PlotView[], count: number, f: Frame): void {
  const [a, b] = [edge(plots[plot.a], f), edge(plots[plot.b], f)];
  if (a === null || b === null) return;
  const { ctx } = f;
  const { gradient } = plot;
  if (a.level && b.level && gradient === null && typeof plot.color === 'number') {
    if (!seen(plot.color)) return;
    ctx.fillStyle = css(plot.color);
    ctx.fillRect(0, Math.min(a.y(0), b.y(0)), f.width, Math.abs(a.y(0) - b.y(0)));
    return;
  }
  const offset = a.level ? b.offset : a.offset;
  const [first, last] = reach({ ...plot, offset }, count, f);
  const upper: [number, number][] = [];
  const lower: [number, number][] = [];
  let paint: { color: number; to: number; top: number; bottom: number } | null = null;
  const shade = ({ color, to, top, bottom }: NonNullable<typeof paint>): string | CanvasGradient | null => {
    if (gradient === null) return css(color);
    const [y0, y1] = [f.y(top), f.y(bottom)];
    if (!Number.isFinite(y0) || !Number.isFinite(y1)) return null;
    const out = ctx.createLinearGradient(0, y0, 0, y0 === y1 ? y0 + 1 : y1);
    // A side without a colour fades to nothing in the hue of the other.
    out.addColorStop(0, css(color === 0 ? to & ~255 : color));
    out.addColorStop(1, css(to === 0 ? color & ~255 : to));
    return out;
  };
  const flush = () => {
    const style = paint !== null && upper.length > 1 && (seen(paint.color) || seen(paint.to)) ? shade(paint) : null;
    if (style !== null) {
      ctx.fillStyle = style;
      ctx.beginPath();
      polygon(ctx, [...upper, ...lower.reverse()]);
      ctx.fill();
    }
    upper.length = 0;
    lower.length = 0;
  };
  let before: [number, number, number] | null = null;
  for (let i = Math.max(0, first - 1); i <= last; i += 1) {
    const [ya, yb] = [a.y(i), b.y(i)];
    if (Number.isNaN(ya) || Number.isNaN(yb)) {
      if (!plot.gaps) {
        flush();
        paint = null;
        before = null;
      }
      continue;
    }
    const x = f.x(i + offset);
    const next = {
      color: paintAt(gradient?.from ?? plot.color, i),
      to: gradient === null ? 0 : paintAt(gradient.to, i),
      top: gradient?.top[i] ?? Number.NaN,
      bottom: gradient?.bottom[i] ?? Number.NaN,
    };
    if (before !== null) {
      if (paint === null || paint.color !== next.color || paint.to !== next.to || !Object.is(paint.top, next.top) || !Object.is(paint.bottom, next.bottom)) {
        flush();
        paint = next;
        upper.push([before[0], before[1]]);
        lower.push([before[0], before[2]]);
      }
      if (a.stepped) upper.push([x, before[1]]);
      if (b.stepped) lower.push([x, before[2]]);
      upper.push([x, ya]);
      lower.push([x, yb]);
    }
    before = [x, ya, yb];
  }
  flush();
}

/** What lies behind the lines: backgrounds, then fills. */
export function paintBehind(scene: ScriptScene, price: boolean, f: Frame): void {
  const shown = scene.plots.filter((p) => !p.hidden && onPrice(scene, p) === price);
  for (const plot of shown) if (plot.kind === 'background') paintBackground(plot, scene.bars, f);
  for (const plot of shown) if (plot.kind === 'fill') paintFill(plot, scene.plots, scene.bars, f);
}

/** The plots themselves, levels over the others. */
export function paintPlots(scene: ScriptScene, price: boolean, f: Frame): void {
  const stacks: Stacks = { above: new Map(), below: new Map() };
  const shown = scene.plots.filter((p) => !p.hidden && onPrice(scene, p) === price);
  for (const plot of shown) {
    switch (plot.kind) {
      case 'line':
        paintLine(plot, scene.bars, f);
        break;
      case 'shape':
        paintShapes(plot, scene.bars, f, stacks);
        break;
      case 'arrow':
        paintArrows(plot, scene.bars, f);
        break;
      case 'candle':
      case 'bar':
        paintCandles(plot, scene.bars, f);
        break;
    }
  }
  for (const plot of shown) if (plot.kind === 'level') paintLevel(plot, f);
}

/** The chart's own bars in the colours a script gives them. */
export function paintBars(scene: ScriptScene, f: Frame, style: BarStyle): void {
  for (const plot of scene.plots) if (plot.kind === 'bar_color' && !plot.hidden) paintBarColors(plot, scene.bars, f, style);
}
