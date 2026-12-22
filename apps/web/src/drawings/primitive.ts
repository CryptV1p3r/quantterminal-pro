/**
 * The drawings layer of a chart pane: a series primitive (on `@tradingview/lwc-toolkit`'s
 * `PluginBase`) that places every drawing from its time and price anchors on each paint, so
 * drawings follow scrolling, zooming and price-scale changes, and paints them on the main pane.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import { createTextWidthCache } from '@tradingview/lwc-toolkit/text/measure';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, Logical, PrimitivePaneViewZOrder } from 'lightweight-charts';

import {
  dateRangeStats,
  fibLevels,
  formatDuration,
  priceRangeStats,
  type Anchor,
  type Drawing,
  type Placed,
  type Point,
  TimeIndex,
} from './model.ts';
import { alpha, CANVAS_SANS, PALETTE } from '../ui/palette.ts';

const COLOR = PALETTE.mark;
const SELECTED = PALETTE.ink;
const UP_FILL = alpha(PALETTE.up, 0.16);
const DOWN_FILL = alpha(PALETTE.down, 0.16);
const RANGE_FILL = alpha(PALETTE.mark, 0.14);
const ZOOM_FILL = alpha(PALETTE.ink, 0.08);
const FIB_COLORS = ['#787b86', '#f23645', '#ff9800', '#4caf50', '#089981', '#00bcd4', '#787b86'];
const FONT = `11px ${CANVAS_SANS}`;
const NOTE_FONT = `12px ${CANVAS_SANS}`;
const widths = createTextWidthCache();

function textWidth(font: string, text: string): number {
  return widths.measure(font, text) ?? text.length * 7;
}

/** Size of a note's box. */
export function noteBox(at: Point, text: string): { x: number; y: number; width: number; height: number } {
  return { x: at.x, y: at.y - 20, width: textWidth(NOTE_FONT, text) + 12, height: 20 };
}

/** A measurement or zoom span being dragged: nothing is stored. */
export interface Measure {
  kind: 'ruler' | 'zoom';
  a: Anchor;
  b: Anchor;
}

/** What the layer draws. */
export interface DrawingScene {
  drawings: readonly Drawing[];
  /** The drawing being placed, drawn like the others. */
  preview: Drawing | null;
  selected: string | null;
  index: TimeIndex | null;
  barTimes: readonly number[];
  priceDecimals: number;
  measure?: Measure | null;
}

/** The canvas target LWC hands a renderer (from `fancy-canvas`, which the chart bundles). */
type CanvasRenderingTarget2D = Parameters<IPrimitivePaneRenderer['draw']>[0];

const EMPTY_SCENE: DrawingScene = { drawings: [], preview: null, selected: null, index: null, barTimes: [], priceDecimals: 2 };

export class DrawingsPrimitive extends PluginBase {
  private scene: DrawingScene = EMPTY_SCENE;
  private readonly view: IPrimitivePaneView;

  constructor() {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: (target) => this.draw(target) };
    this.view = { zOrder: (): PrimitivePaneViewZOrder => 'top', renderer: () => renderer };
  }

  setScene(scene: DrawingScene): void {
    this.scene = scene;
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  /** Pixel x of a time, or `null` when the chart has no bars. */
  timeToX(time: number): number | null {
    const logical = this.scene.index?.toLogical(time);
    if (logical === null || logical === undefined) return null;
    return this.chart.timeScale().logicalToCoordinate(logical as Logical);
  }

  priceToY(price: number): number | null {
    return this.series.priceToCoordinate(price);
  }

  /** The anchor under a pixel position. */
  toAnchor(p: Point): Anchor | null {
    const logical = this.chart.timeScale().coordinateToLogical(p.x);
    const price = this.series.coordinateToPrice(p.y);
    if (logical === null || price === null) return null;
    const time = this.scene.index?.toTime(logical);
    return time === null || time === undefined ? null : { time, price };
  }

  /** Every drawing (and the preview) in pixels, in paint order. */
  place(): Placed[] {
    const all = this.scene.preview === null ? this.scene.drawings : [...this.scene.drawings, this.scene.preview];
    const out: Placed[] = [];
    for (const drawing of all) {
      const points: Point[] = [];
      for (const a of drawing.anchors) {
        const x = this.timeToX(a.time);
        const y = this.priceToY(a.price);
        if (x === null || y === null) break;
        points.push({ x, y });
      }
      if (points.length !== drawing.anchors.length) continue;
      const placed: Placed = { drawing, points };
      const [a, b] = drawing.anchors;
      if (drawing.kind === 'fib' && a !== undefined && b !== undefined) {
        placed.levels = fibLevels(a, b).map((level) => this.priceToY(level.price) ?? Number.NaN);
      }
      const first = points[0];
      if (drawing.kind === 'note' && first !== undefined) placed.box = noteBox(first, drawing.text ?? '');
      out.push(placed);
    }
    return out;
  }

  private format(price: number): string {
    return price.toFixed(this.scene.priceDecimals);
  }

  private draw(target: CanvasRenderingTarget2D): void {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      ctx.font = FONT;
      ctx.lineWidth = 1.5;
      for (const placed of this.place()) {
        const selected = placed.drawing.id === this.scene.selected;
        this.paint(ctx, placed, mediaSize.width, mediaSize.height, selected);
        if (selected || placed.drawing === this.scene.preview) {
          ctx.fillStyle = SELECTED;
          // A brush stroke shows its two ends; other drawings a handle per anchor.
          const handles = placed.drawing.kind === 'brush' ? [placed.points[0], placed.points.at(-1)] : placed.points;
          for (const p of handles) if (p !== undefined) ctx.fillRect(p.x - 4, p.y - 4, 8, 8);
        }
      }
      if (this.scene.measure) this.paintMeasure(ctx, this.scene.measure, mediaSize.height);
      ctx.restore();
    });
  }

  /** The ruler's box with change, percent, bars and time, or the zoom tool's band. */
  private paintMeasure(ctx: CanvasRenderingContext2D, measure: Measure, height: number): void {
    const ax = this.timeToX(measure.a.time);
    const bx = this.timeToX(measure.b.time);
    if (ax === null || bx === null) return;
    const left = Math.min(ax, bx);
    const w = Math.abs(bx - ax);
    if (measure.kind === 'zoom') {
      ctx.fillStyle = ZOOM_FILL;
      ctx.fillRect(left, 0, w, height);
      ctx.strokeStyle = COLOR;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(left, 0, w, height);
      ctx.setLineDash([]);
      return;
    }
    const ay = this.priceToY(measure.a.price);
    const by = this.priceToY(measure.b.price);
    if (ay === null || by === null) return;
    const top = Math.min(ay, by);
    const h = Math.abs(by - ay);
    const price = priceRangeStats(measure.a, measure.b);
    const span = dateRangeStats(measure.a, measure.b, this.scene.barTimes);
    const up = price.change >= 0;
    ctx.fillStyle = up ? UP_FILL : DOWN_FILL;
    ctx.fillRect(left, top, w, h);
    ctx.strokeStyle = up ? PALETTE.up : PALETTE.down;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    const sign = up ? '+' : '';
    const lines = [
      `${sign}${this.format(price.change)} (${sign}${(price.percent * 100).toFixed(2)}%)`,
      `${span.bars} bars, ${formatDuration(span.ms)}`,
    ];
    const boxW = Math.max(...lines.map((l) => textWidth(FONT, l))) + 16;
    const boxX = left + w / 2 - boxW / 2;
    const boxY = up ? top - 44 : top + h + 6;
    ctx.fillStyle = up ? alpha(PALETTE.up, 0.92) : alpha(PALETTE.down, 0.92);
    ctx.fillRect(boxX, boxY, boxW, 38);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    lines.forEach((line, i) => ctx.fillText(line, boxX + boxW / 2, boxY + 11 + i * 16));
  }

  private label(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: string): void {
    const w = textWidth(FONT, text) + 8;
    ctx.fillStyle = 'rgba(15, 15, 15, 0.88)';
    ctx.fillRect(x - w / 2, y - 9, w, 18);
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y);
  }

  private paint(ctx: CanvasRenderingContext2D, placed: Placed, width: number, height: number, selected: boolean): void {
    const { drawing, points } = placed;
    const [a, b] = points;
    if (a === undefined) return;
    const stroke = selected ? SELECTED : COLOR;
    ctx.strokeStyle = stroke;
    ctx.setLineDash([]);
    switch (drawing.kind) {
      case 'trendline': {
        if (b === undefined) return;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        return;
      }
      case 'hline': {
        ctx.beginPath();
        ctx.moveTo(0, a.y);
        ctx.lineTo(width, a.y);
        ctx.stroke();
        const price = drawing.anchors[0]?.price ?? 0;
        const text = this.format(price);
        this.label(ctx, text, width - textWidth(FONT, text) / 2 - 10, a.y, stroke);
        return;
      }
      case 'vline': {
        ctx.beginPath();
        ctx.moveTo(a.x, 0);
        ctx.lineTo(a.x, height);
        ctx.stroke();
        return;
      }
      case 'fib': {
        const [first, second] = drawing.anchors;
        if (b === undefined || first === undefined || second === undefined) return;
        const left = Math.min(a.x, b.x);
        const right = Math.max(a.x, b.x);
        const levels = fibLevels(first, second);
        const ys = placed.levels ?? [];
        levels.forEach((level, i) => {
          const y = ys[i];
          const next = ys[i + 1];
          if (y === undefined || Number.isNaN(y)) return;
          const color = FIB_COLORS[i] ?? COLOR;
          if (next !== undefined && !Number.isNaN(next)) {
            ctx.globalAlpha = 0.08;
            ctx.fillStyle = color;
            ctx.fillRect(left, Math.min(y, next), right - left, Math.abs(next - y));
            ctx.globalAlpha = 1;
          }
          ctx.strokeStyle = selected ? SELECTED : color;
          ctx.beginPath();
          ctx.moveTo(left, y);
          ctx.lineTo(right, y);
          ctx.stroke();
          ctx.fillStyle = color;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          ctx.fillText(`${level.ratio} (${this.format(level.price)})`, left + 4, y - 2);
        });
        ctx.strokeStyle = stroke;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        return;
      }
      case 'price_range':
      case 'date_range': {
        const [first, second] = drawing.anchors;
        if (b === undefined || first === undefined || second === undefined) return;
        const x = Math.min(a.x, b.x);
        const y = Math.min(a.y, b.y);
        const w = Math.abs(b.x - a.x);
        const h = Math.abs(b.y - a.y);
        let text: string;
        if (drawing.kind === 'price_range') {
          const stats = priceRangeStats(first, second);
          ctx.fillStyle = stats.change >= 0 ? UP_FILL : DOWN_FILL;
          const sign = stats.change >= 0 ? '+' : '';
          text = `${sign}${this.format(stats.change)} (${sign}${(stats.percent * 100).toFixed(2)}%)`;
        } else {
          const stats = dateRangeStats(first, second, this.scene.barTimes);
          ctx.fillStyle = RANGE_FILL;
          text = `${stats.bars} bars, ${formatDuration(stats.ms)}`;
        }
        ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);
        this.label(ctx, text, x + w / 2, Math.max(y - 12, 10), stroke);
        return;
      }
      case 'brush': {
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        for (const p of points.slice(1)) ctx.lineTo(p.x, p.y);
        ctx.stroke();
        ctx.lineWidth = 1.5;
        return;
      }
      case 'note': {
        const box = placed.box ?? noteBox(a, drawing.text ?? '');
        ctx.fillStyle = 'rgba(30, 34, 45, 0.94)';
        ctx.fillRect(box.x, box.y, box.width, box.height);
        ctx.strokeRect(box.x, box.y, box.width, box.height);
        ctx.font = NOTE_FONT;
        ctx.fillStyle = PALETTE.ink;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(drawing.text ?? '', box.x + 6, box.y + box.height / 2);
        ctx.font = FONT;
        return;
      }
    }
  }
}
