/**
 * A script on one pane of a chart: a series primitive that paints its scene on every frame from
 * where the bars and prices are, so it follows scrolling, zooming and the price scale. A script
 * over the price hangs on the chart's own series and, for what lies behind the candles, on an
 * unseen series under them; one with a pane of its own hangs on an unseen series there, and on
 * the chart's as well when it puts something on the price.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import { PriceScaleMode, type AutoscaleInfo, type IPrimitivePaneRenderer, type IPrimitivePaneView, type ISeriesApi, type ISeriesPrimitiveAxisView, type Logical, type SeriesType } from 'lightweight-charts';

import type { TimeIndex } from '../drawings/model.ts';
import { inkOn } from '../ui/palette.ts';
import type { Frame, FrameBar } from './canvas.ts';
import { paintDrawings, paintTables, type Tip } from './paintDrawings.ts';
import { paintBars, paintBehind, paintPlots, type BarStyle } from './paintPlots.ts';
import { newestColor, onPrice, priceRange, type ScriptScene } from './scene.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

/** The chart's own bars, for marks above and below them and for scripts that colour them. */
export interface ChartBars {
  series: ISeriesApi<SeriesType>;
  /** `null` when they are not drawn as bars. */
  style: BarStyle | null;
}

export interface ScriptView {
  scene: ScriptScene;
  /** Place of the scene's first bar on the chart. */
  shift: number;
  index: TimeIndex;
  bars: ChartBars;
  /** Writes the newest values on the scale; `null` leaves them out. */
  label: ((value: number) => string) | null;
}

export class ScriptPrimitive extends PluginBase {
  private view: ScriptView | null = null;
  private tips: Tip[] = [];
  private range: AutoscaleInfo | null = null;
  private readonly views: readonly IPrimitivePaneView[];

  constructor(
    /** `under`: the price pane, behind the candles; `price`: the same pane, over them; `own`: the script's pane. */
    private readonly place: 'under' | 'price' | 'own',
  ) {
    super();
    const price = place !== 'own';
    const layer = (zOrder: 'bottom' | 'normal' | 'top', paint: (view: ScriptView, frame: Frame) => void): IPrimitivePaneView => {
      const renderer: IPrimitivePaneRenderer = { draw: (target) => this.paint(target, paint) };
      return { zOrder: () => zOrder, renderer: () => renderer };
    };
    const main = layer('normal', ({ scene, bars }, f) => {
      this.tips = [];
      if (place === 'price' && bars.style !== null) paintBars(scene, f, bars.style);
      if (price && scene.behind !== (place === 'under')) return;
      paintPlots(scene, price, f);
      paintDrawings(scene, price, f, this.tips);
    });
    this.views = place === 'under' ? [main] : [layer('bottom', ({ scene }, f) => paintBehind(scene, price, f)), main, layer('top', ({ scene }, f) => paintTables(scene, price, f, this.tips))];
  }

  set(view: ScriptView | null): void {
    this.view = view;
    if (view === null) this.tips = [];
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.view === null ? [] : this.views;
  }

  /** The plots stay on screen; drawings do not move the scale. */
  autoscaleInfo(first: Logical, last: Logical): AutoscaleInfo | null {
    this.range = this.rangeOf(first, last);
    return this.range;
  }

  /** What the scale was last asked to hold. */
  scale(): AutoscaleInfo | null {
    return this.range;
  }

  private rangeOf(first: number, last: number): AutoscaleInfo | null {
    if (this.view === null || this.place === 'under') return null;
    const { scene, shift } = this.view;
    const range = priceRange(scene, this.place === 'price', first - shift, last - shift);
    if (range === null) return null;
    const [low, high] = range;
    // One flat line still needs a scale around it.
    const pad = low === high ? Math.abs(low) * 0.01 || 1 : 0;
    return { priceRange: { minValue: low - pad, maxValue: high + pad } };
  }

  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    const label = this.view?.label;
    if (this.view === null || label === null || label === undefined) return [];
    const { scene } = this.view;
    return scene.plots.flatMap((plot): ISeriesPrimitiveAxisView[] => {
      if (plot.kind !== 'line' || plot.hidden || onPrice(scene, plot) !== (this.place === 'price')) return [];
      const value = plot.values.findLast((v) => Number.isFinite(v));
      const color = newestColor(plot.color, '');
      if (value === undefined || color === '') return [];
      return [{ coordinate: () => this.series.priceToCoordinate(value) ?? -100, text: () => label(value), textColor: () => inkOn(color), backColor: () => color }];
    });
  }

  /** What the place under a pixel has to say, if anything. */
  tipAt(x: number, y: number): string | null {
    return this.tips.findLast((t) => x >= t.x && x <= t.x + t.width && y >= t.y && y <= t.y + t.height)?.text ?? null;
  }

  private paint(target: Target, paint: (view: ScriptView, frame: Frame) => void): void {
    const { view } = this;
    if (view === null) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize: { width, height } }) => {
      const scale = this.chart.timeScale();
      const range = scale.getVisibleLogicalRange();
      const origin = scale.logicalToCoordinate(0 as Logical);
      if (range === null || origin === null) return;
      const { shift, index, bars, scene } = view;
      const spacing = scale.options().barSpacing;
      const x0 = origin + shift * spacing;
      const y = this.pricesOf(this.place === 'own' ? this.series : bars.series, height);
      const seriesBar = (bar: number): FrameBar | null => {
        if (bar < 0 || bar >= scene.bars) return null;
        const data = bars.series.dataByIndex(bar + shift) as (Partial<FrameBar> & { value?: number }) | null;
        if (data === null) return null;
        const close = data.close ?? data.value;
        if (close === undefined) return null;
        return { open: data.open ?? close, high: data.high ?? close, low: data.low ?? close, close };
      };
      ctx.save();
      paint(view, {
        ctx,
        width,
        height,
        ratio: ctx.getTransform().a,
        x: (bar) => x0 + bar * spacing,
        y,
        barAt: (time) => (index.toLogical(time) ?? Number.NaN) - shift,
        bar: seriesBar,
        spacing,
        first: Math.floor(range.from) - 1 - shift,
        last: Math.ceil(range.to) + 1 - shift,
      });
      ctx.restore();
    });
  }

  /** Pixel of a price. Asking the scale costs a search of the bars each time, so a straight scale is asked twice only. */
  private pricesOf(series: ISeriesApi<SeriesType>, height: number): (price: number) => number {
    const [top, bottom] = [series.coordinateToPrice(0), series.coordinateToPrice(height)];
    if (series.priceScale().options().mode === PriceScaleMode.Logarithmic || top === null || bottom === null || top === bottom) return (price) => series.priceToCoordinate(price) ?? Number.NaN;
    const step = height / (bottom - top);
    return (price) => (price - top) * step;
  }
}
