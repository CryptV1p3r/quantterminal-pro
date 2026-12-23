/**
 * The drawings layer of a chart pane: a series primitive (on `@tradingview/lwc-toolkit`'s
 * `PluginBase`) that places every drawing from its time and price anchors on each paint, so
 * drawings follow scrolling, zooming and price-scale changes, and paints the shapes `shapes.ts`
 * gives it. Horizontal and vertical lines, and the anchors of the selected drawing, are also
 * marked on the price and time scales.
 */

import type { NormalizedBar } from '@quantterminal/sdk';
import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import { createTextWidthCache } from '@tradingview/lwc-toolkit/text/measure';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitiveAxisView, Logical, PrimitivePaneViewZOrder } from 'lightweight-charts';

import { priceFormatter } from '../chart/priceFormat.ts';
import { alpha, CANVAS_SANS, PALETTE } from '../ui/palette.ts';
import { dateRangeStats, formatDuration, priceRangeStats, styleOf, type Anchor, type Drawing, type DrawingKind, type LineDash, type Point, type TimeIndex } from './model.ts';
import { hitTest, placeDrawing, textBox, visibleHandles, type Hit, type PlacedDrawing, type Shape, type ShapeWorld } from './shapes.ts';

const UP_FILL = alpha(PALETTE.up, 0.16);
const DOWN_FILL = alpha(PALETTE.down, 0.16);
const ZOOM_FILL = alpha(PALETTE.ink, 0.08);
const DASHES: Record<LineDash, number[]> = { solid: [], dashed: [6, 5], dotted: [1.5, 3.5] };
const widths = createTextWidthCache();

const font = (size: number) => `${size}px ${CANVAS_SANS}`;
export const measureText = (text: string, size: number): number => widths.measure(font(size), text) ?? text.length * size * 0.6;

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
  bars: readonly NormalizedBar[];
  barTimes: readonly number[];
  priceDecimals: number;
  /** Labels on the time scale. */
  formatTime?: (time: number) => string;
  profile?: ShapeWorld['profile'];
  measure?: Measure | null;
}

/** The canvas target LWC hands a renderer (from `fancy-canvas`, which the chart bundles). */
type CanvasRenderingTarget2D = Parameters<IPrimitivePaneRenderer['draw']>[0];

const EMPTY_SCENE: DrawingScene = { drawings: [], preview: null, selected: null, index: null, bars: [], barTimes: [], priceDecimals: 2 };

/** Kinds always marked on a scale, selected or not. */
const ON_PRICE_SCALE: ReadonlySet<DrawingKind> = new Set(['hline', 'hray', 'crossline']);
const ON_TIME_SCALE: ReadonlySet<DrawingKind> = new Set(['vline', 'crossline']);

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

  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    const format = priceFormatter(this.scene.priceDecimals);
    return this.marked(ON_PRICE_SCALE, (a) => a.price).map(([price, color, ink]) => ({
      coordinate: () => this.priceToY(price) ?? -100,
      text: () => format(price),
      textColor: () => ink,
      backColor: () => color,
    }));
  }

  timeAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    const { formatTime } = this.scene;
    if (formatTime === undefined) return [];
    return this.marked(ON_TIME_SCALE, (a) => a.time).map(([time, color, ink]) => ({
      coordinate: () => this.timeToX(time) ?? -1000,
      text: () => formatTime(time),
      textColor: () => ink,
      backColor: () => color,
    }));
  }

  /** The values to mark on a scale: those of `kinds`, and every anchor of the selected drawing. */
  private marked(kinds: ReadonlySet<DrawingKind>, of: (a: Anchor) => number): [number, string, string][] {
    const { drawings, selected } = this.scene;
    return drawings.flatMap((drawing) => {
      const always = kinds.has(drawing.kind);
      if (drawing.hidden === true || (!always && drawing.id !== selected) || drawing.anchors.length > 12) return [];
      const values = [...new Set((always ? drawing.anchors.slice(0, 1) : drawing.anchors).map(of))];
      return values.map((value): [number, string, string] => (always ? [value, styleOf(drawing).color, PALETTE.canvas] : [value, PALETTE.edge, PALETTE.ink]));
    });
  }

  /** Pixel x of a time, or `null` when the chart has no bars. */
  timeToX(time: number): number | null {
    const logical = this.scene.index?.toLogical(time);
    return logical === null || logical === undefined ? null : this.xOf(logical);
  }

  /** Pixel x of a bar index, whole or between two bars. */
  private xOf(logical: number): number | null {
    const scale = this.chart.timeScale();
    const whole = Math.floor(logical);
    const x = scale.logicalToCoordinate(whole as Logical);
    return x === null ? null : x + (logical - whole) * scale.options().barSpacing;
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

  private world(): ShapeWorld {
    const { bars, barTimes, priceDecimals, profile } = this.scene;
    const { width, height } = this.chart.paneSize(0);
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const price = priceFormatter(priceDecimals);
    return {
      width,
      height,
      x: (time) => this.timeToX(time) ?? Number.NaN,
      xAt: (index) => this.xOf(index) ?? Number.NaN,
      y: (value) => this.priceToY(value) ?? Number.NaN,
      price,
      measure: measureText,
      bars,
      barTimes,
      visible: range === null ? [0, -1] : [Math.floor(range.from) - 1, Math.ceil(range.to) + 1],
      profile: profile ?? null,
    };
  }

  /** Every shown drawing (and the preview) in pixels, in paint order. */
  place(): PlacedDrawing[] {
    if (this.scene.index === null) return [];
    const world = this.world();
    const all = this.scene.preview === null ? this.scene.drawings : [...this.scene.drawings, this.scene.preview];
    return all.flatMap((drawing) => (drawing.hidden === true ? [] : (placeDrawing(drawing, world) ?? [])));
  }

  /** The drawing under a pixel position, or within `tolerance` of it. */
  hit(p: Point, tolerance?: number): Hit | null {
    return hitTest(this.place(), p, this.scene.selected, measureText, tolerance);
  }

  /** Where the point a hit is about is drawn. */
  handleAt({ id, anchor }: Hit): Point | null {
    return anchor === null ? null : (this.place().find((d) => d.drawing.id === id)?.handles[anchor] ?? null);
  }

  /** The box of a drawing's text, where its editor opens. */
  textAt(id: string): Point | null {
    const shape = this.place()
      .find((d) => d.drawing.id === id)
      ?.shapes.findLast((s) => s.type === 'text' && s.silent !== true);
    return shape?.type === 'text' ? textBox(shape, measureText) : null;
  }

  private draw(target: CanvasRenderingTarget2D): void {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      for (const placed of this.place()) {
        for (const shape of placed.shapes) paintShape(ctx, shape);
        if (placed.drawing.id !== this.scene.selected && placed.drawing !== this.scene.preview) continue;
        ctx.setLineDash([]);
        for (const p of visibleHandles(placed)) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = PALETTE.panel;
          ctx.fill();
          ctx.strokeStyle = PALETTE.ink;
          ctx.lineWidth = 1.5;
          ctx.stroke();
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
    ctx.lineWidth = 1.5;
    if (measure.kind === 'zoom') {
      ctx.fillStyle = ZOOM_FILL;
      ctx.fillRect(left, 0, w, height);
      ctx.strokeStyle = PALETTE.mark;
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
    const color = up ? PALETTE.up : PALETTE.down;
    ctx.fillStyle = up ? UP_FILL : DOWN_FILL;
    ctx.fillRect(left, top, w, h);
    ctx.strokeStyle = color;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    const sign = up ? '+' : '';
    const format = priceFormatter(this.scene.priceDecimals);
    paintShape(ctx, {
      type: 'text',
      x: left + w / 2,
      y: up ? top - 26 : top + h + 26,
      text: `${sign}${format(price.change)} (${sign}${(price.percent * 100).toFixed(2)}%)\n${span.bars} bars, ${formatDuration(span.ms)}`,
      color: PALETTE.canvas,
      size: 11,
      align: 'center',
      base: 'middle',
      box: color,
    });
  }
}

/** Paints one shape. */
function paintShape(ctx: CanvasRenderingContext2D, shape: Shape): void {
  if (shape.type === 'text') {
    const box = textBox(shape, measureText);
    if (shape.box !== undefined) {
      ctx.fillStyle = shape.box;
      ctx.beginPath();
      ctx.roundRect(box.x, box.y, box.width, box.height, 3);
      ctx.fill();
      if (shape.border !== undefined) {
        ctx.strokeStyle = shape.border;
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        ctx.stroke();
      }
    }
    ctx.font = font(shape.size);
    ctx.fillStyle = shape.color;
    ctx.textAlign = shape.align;
    ctx.textBaseline = 'middle';
    const lines = shape.text.split('\n');
    const step = shape.size * 1.35;
    const first = box.y + box.height / 2 - ((lines.length - 1) * step) / 2;
    lines.forEach((line, i) => ctx.fillText(line, shape.x, first + i * step + 0.5));
    return;
  }
  if (shape.type === 'ellipse') {
    ctx.beginPath();
    ctx.ellipse(shape.x, shape.y, shape.rx, shape.ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = shape.fill;
    ctx.fill();
    stroke(ctx, shape.color, shape.width, shape.dash);
    return;
  }
  const { points } = shape;
  const [first] = points;
  if (first === undefined) return;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  for (const p of points.slice(1)) ctx.lineTo(p.x, p.y);
  if (shape.type === 'polygon') {
    ctx.closePath();
    if (shape.fill !== null) {
      ctx.fillStyle = shape.fill;
      ctx.fill();
    }
    if (shape.color !== undefined) stroke(ctx, shape.color, shape.width ?? 1, shape.dash ?? 'solid');
    return;
  }
  stroke(ctx, shape.color, shape.width, shape.dash ?? 'solid');
  const [before, tip] = points.slice(-2);
  if (shape.arrow === true && before !== undefined && tip !== undefined) arrowHead(ctx, before, tip, shape.color, shape.width);
}

function stroke(ctx: CanvasRenderingContext2D, color: string, width: number, dash: LineDash): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineJoin = 'round';
  ctx.lineCap = dash === 'solid' ? 'round' : 'butt';
  ctx.setLineDash(DASHES[dash].map((x) => x * Math.max(1, width * 0.75)));
  ctx.stroke();
  ctx.setLineDash([]);
}

function arrowHead(ctx: CanvasRenderingContext2D, from: Point, tip: Point, color: string, width: number): void {
  if (Math.hypot(tip.x - from.x, tip.y - from.y) < 4) return;
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
  const size = 6 + width * 2;
  ctx.beginPath();
  for (const side of [-1, 1]) {
    ctx.moveTo(tip.x - size * Math.cos(angle + side * 0.5), tip.y - size * Math.sin(angle + side * 0.5));
    ctx.lineTo(tip.x, tip.y);
  }
  stroke(ctx, color, width, 'solid');
}
