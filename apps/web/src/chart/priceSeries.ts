/**
 * Chart types Lightweight Charts has no series for, drawn as one custom series: columns from the
 * foot of the pane, candles as wide as their volume, the high-low-close area, Kagi lines and
 * point and figure columns.
 */

import { customSeriesDefaultOptions, type CustomData, type CustomSeriesOptions, type CustomSeriesPricePlotValues, type CustomSeriesWhitespaceData, type ICustomSeriesPaneRenderer, type ICustomSeriesPaneView, type PaneRendererCustomData, type PriceToCoordinateConverter, type Time } from 'lightweight-charts';

import { alpha, PALETTE } from '../ui/palette.ts';
import { hasRisen } from './adapters.ts';
import type { ColorBase } from './settings.ts';

export const PRICE_SHAPES = ['columns', 'volume_candles', 'hlc_area', 'kagi', 'point_figure'] as const;
export type PriceShape = (typeof PRICE_SHAPES)[number];

export interface PricePoint extends CustomData<Time> {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PriceSeriesOptions extends CustomSeriesOptions {
  shape: PriceShape;
  upColor: string;
  downColor: string;
  lineColor: string;
  /** What candles as wide as their volume take their colour from. */
  colorBy: ColorBase;
  /** Point and figure: the height of one X or O, in price. */
  boxSize: number;
}

export const PRICE_SERIES_DEFAULTS: PriceSeriesOptions = {
  ...customSeriesDefaultOptions,
  shape: 'columns',
  upColor: PALETTE.up,
  downColor: PALETTE.down,
  lineColor: PALETTE.ink,
  colorBy: 'open',
  boxSize: 1,
  priceLineVisible: false,
  lastValueVisible: false,
};

type Target = Parameters<ICustomSeriesPaneRenderer['draw']>[0];
type Row = { x: number; bar: PricePoint };

class PriceRenderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, PricePoint> | null = null;
  options: PriceSeriesOptions = PRICE_SERIES_DEFAULTS;

  draw(target: Target, priceToY: PriceToCoordinateConverter): void {
    const { data, options } = this;
    if (data === null || data.visibleRange === null) return;
    const rows: Row[] = [];
    // One bar more on each side: lines run on past the edges of the pane.
    const from = Math.max(0, data.visibleRange.from - 1);
    const to = Math.min(data.bars.length, data.visibleRange.to + 1);
    for (let i = from; i < to; i += 1) {
      const item = data.bars[i];
      if (item !== undefined && typeof (item.originalData as Partial<PricePoint>).close === 'number') rows.push({ x: item.x, bar: item.originalData });
    }
    const first = data.bars[from - 1]?.originalData as Partial<PricePoint> | undefined;
    const spacing = data.barSpacing * Math.max(1, data.conflationFactor);
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const y = (price: number) => priceToY(price) ?? Number.NaN;
      if (options.shape === 'columns') this.columns(ctx, rows, y, spacing, mediaSize.height, first?.close);
      else if (options.shape === 'volume_candles') this.volumeCandles(ctx, rows, y, spacing, first);
      else if (options.shape === 'hlc_area') this.area(ctx, rows, y);
      else if (options.shape === 'kagi') this.kagi(ctx, data, y);
      else this.pointFigure(ctx, rows, y, spacing);
    });
  }

  private columns(ctx: CanvasRenderingContext2D, rows: readonly Row[], y: (p: number) => number, spacing: number, foot: number, before: number | undefined): void {
    const width = Math.max(1, Math.floor(spacing * 0.7));
    let previous = before;
    for (const { x, bar } of rows) {
      ctx.fillStyle = alpha(bar.close >= (previous ?? bar.open) ? this.options.upColor : this.options.downColor, 0.75);
      const top = y(bar.close);
      ctx.fillRect(Math.round(x - width / 2), top, width, foot - top);
      previous = bar.close;
    }
  }

  private volumeCandles(ctx: CanvasRenderingContext2D, rows: readonly Row[], y: (p: number) => number, spacing: number, first: Partial<PricePoint> | undefined): void {
    let before = first?.close === undefined ? undefined : { close: first.close };
    const largest = rows.reduce((max, { bar }) => Math.max(max, bar.volume), 0);
    for (const { x, bar } of rows) {
      ctx.fillStyle = hasRisen(bar, before, this.options.colorBy) ? this.options.upColor : this.options.downColor;
      before = bar;
      const share = largest > 0 ? bar.volume / largest : 1;
      const width = Math.max(1, spacing * 0.94 * (0.12 + 0.88 * share));
      const [top, bottom] = [y(Math.max(bar.open, bar.close)), y(Math.min(bar.open, bar.close))];
      ctx.fillRect(Math.round(x) - 0.5, y(bar.high), 1, y(bar.low) - y(bar.high));
      ctx.fillRect(x - width / 2, top, width, Math.max(1, bottom - top));
    }
  }

  private area(ctx: CanvasRenderingContext2D, rows: readonly Row[], y: (p: number) => number): void {
    const trace = (of: (bar: PricePoint) => number, start = true) => rows.forEach(({ x, bar }, i) => (i === 0 && start ? ctx.moveTo(x, y(of(bar))) : ctx.lineTo(x, y(of(bar)))));
    const between = (of: (bar: PricePoint) => number, color: string) => {
      ctx.beginPath();
      trace(of);
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i];
        if (row !== undefined) ctx.lineTo(row.x, y(row.bar.close));
      }
      ctx.closePath();
      ctx.fillStyle = alpha(color, 0.12);
      ctx.fill();
    };
    between((bar) => bar.high, this.options.upColor);
    between((bar) => bar.low, this.options.downColor);
    const line = (of: (bar: PricePoint) => number, color: string, width: number) => {
      ctx.beginPath();
      trace(of);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineJoin = 'round';
      ctx.stroke();
    };
    line((bar) => bar.high, alpha(this.options.upColor, 0.7), 1);
    line((bar) => bar.low, alpha(this.options.downColor, 0.7), 1);
    line((bar) => bar.close, this.options.lineColor, 2);
  }

  /** Each line runs from its start to its end; it is thick (demand) above the last high and thin (supply) below the last low. */
  private kagi(ctx: CanvasRenderingContext2D, data: PaneRendererCustomData<Time, PricePoint>, y: (p: number) => number): void {
    const range = data.visibleRange;
    if (range === null) return;
    let thick = true;
    let high = Number.POSITIVE_INFINITY;
    let low = Number.NEGATIVE_INFINITY;
    const stroke = (x0: number, y0: number, x1: number, y1: number) => {
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.strokeStyle = thick ? this.options.upColor : this.options.downColor;
      ctx.lineWidth = thick ? 3 : 1.5;
      ctx.lineCap = 'square';
      ctx.stroke();
    };
    // The thickness depends on every line before, so the walk starts at the first one.
    for (let i = 0; i < Math.min(data.bars.length, range.to + 1); i += 1) {
      const item = data.bars[i];
      const bar = item?.originalData;
      if (item === undefined || bar === undefined || typeof bar.close !== 'number') continue;
      const seen = i >= range.from - 1;
      const breaks = bar.close > bar.open ? !thick && bar.close > high : thick && bar.close < low;
      const turn = breaks ? (bar.close > bar.open ? high : low) : null;
      if (seen) stroke(item.x, y(bar.open), item.x, y(turn ?? bar.close));
      if (breaks) {
        thick = !thick;
        if (seen && turn !== null) stroke(item.x, y(turn), item.x, y(bar.close));
      }
      const next = data.bars[i + 1];
      if (seen && next !== undefined) stroke(item.x, y(bar.close), next.x, y(bar.close));
      if (bar.close > bar.open) high = bar.close;
      else low = bar.close;
    }
  }

  private pointFigure(ctx: CanvasRenderingContext2D, rows: readonly Row[], y: (p: number) => number, spacing: number): void {
    const box = this.options.boxSize;
    if (!(box > 0)) return;
    const half = Math.max(1, spacing * 0.4);
    for (const { x, bar } of rows) {
      const up = bar.close > bar.open;
      ctx.strokeStyle = up ? this.options.upColor : this.options.downColor;
      const height = Math.abs(y(bar.low) - y(bar.low + box));
      if (height < 3 || spacing < 4) {
        // Too small to read as letters: the column alone.
        ctx.fillStyle = ctx.strokeStyle;
        ctx.fillRect(x - half, y(bar.high), Math.max(1, half * 2), Math.max(1, y(bar.low) - y(bar.high)));
        continue;
      }
      ctx.lineWidth = 1.5;
      const boxes = Math.round((bar.high - bar.low) / box);
      ctx.beginPath();
      for (let k = 0; k < boxes; k += 1) {
        const bottom = y(bar.low + k * box) - 1;
        const top = y(bar.low + (k + 1) * box) + 1;
        if (up) {
          ctx.moveTo(x - half, bottom);
          ctx.lineTo(x + half, top);
          ctx.moveTo(x - half, top);
          ctx.lineTo(x + half, bottom);
        } else {
          const middle = (top + bottom) / 2;
          ctx.moveTo(x + half, middle);
          ctx.ellipse(x, middle, half, Math.max(0.5, (bottom - top) / 2), 0, 0, Math.PI * 2);
        }
      }
      ctx.stroke();
    }
  }
}

export class PriceSeries implements ICustomSeriesPaneView<Time, PricePoint, PriceSeriesOptions> {
  private readonly view = new PriceRenderer();

  renderer(): ICustomSeriesPaneRenderer {
    return this.view;
  }

  update(data: PaneRendererCustomData<Time, PricePoint>, options: PriceSeriesOptions): void {
    this.view.data = data;
    this.view.options = options;
  }

  priceValueBuilder(point: PricePoint): CustomSeriesPricePlotValues {
    return this.view.options.shape === 'columns' ? [point.close] : [point.high, point.low, point.close];
  }

  isWhitespace(data: PricePoint | CustomSeriesWhitespaceData<Time>): data is CustomSeriesWhitespaceData<Time> {
    return (data as Partial<PricePoint>).close === undefined;
  }

  defaultOptions(): PriceSeriesOptions {
    return PRICE_SERIES_DEFAULTS;
  }
}
