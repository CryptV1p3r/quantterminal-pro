/**
 * The indicators of one chart: a Lightweight Charts series per output (line, step line, columns,
 * area or dots), their levels and fills, candlestick patterns as marks on their bars, and one pane
 * per oscillator below the price. New data on the same indicators redraws only the newest points;
 * a changed look restyles the series in place; anything else rebuilds them, with every pane at the
 * height the user gave it. A script of the user paints itself (`scripts/primitive.ts`).
 */

import type { IndicatorSeries } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import {
  AreaSeries,
  HistogramSeries,
  LineSeries,
  LineStyle,
  LineType,
  PriceScaleMode,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type SeriesType,
  type Time,
} from 'lightweight-charts';

import { toChartTime } from '../chart/adapters.ts';
import { priceFormatter } from '../chart/priceFormat.ts';
import { alpha, PALETTE } from '../ui/palette.ts';
import { IndicatorDecor } from './decor.ts';
import { scaleFormat, valueFormatter } from './format.ts';
import type { TimeIndex } from '../drawings/model.ts';
import { ScriptPrimitive, type ChartBars } from '../scripts/primitive.ts';
import type { ChartIndicator } from './instance.ts';
import { PATTERN_MARKS, drawsOnPrice, type Dash, type PlotLook } from './looks.ts';
import { changedFrom, toLineData, type DrawnLine } from './series.ts';
import { VISIBLE_PROFILE, VisibleProfile, type ProfileSettings } from './visibleProfile.ts';

interface Plot {
  output: string;
  api: ISeriesApi<SeriesType>;
  look: PlotLook;
  /** What is on the chart, and the outputs its colours came from. */
  drawn: DrawnLine | undefined;
}

interface Entry {
  key: string;
  own: boolean;
  plots: Plot[];
  decor: IndicatorDecor | null;
  profile: VisibleProfile | null;
  script: ScriptParts | null;
}

/** A script on a chart. */
interface ScriptParts {
  /** What it puts on the price: over the candles, and behind them. */
  price: ScriptPrimitive;
  under: ScriptPrimitive;
  /** Its own pane, with the unseen series that gives the pane a scale. */
  own: { painter: ScriptPrimitive; anchor: ISeriesApi<'Line'>; until: number | null } | null;
}

export interface LayerOptions {
  /** Newest values on the scale of an indicator's own pane. */
  labels: boolean;
  priceDecimals: number;
  /** The bars drawn, for what is computed while drawing. */
  bars: readonly NormalizedBar[];
  index: TimeIndex | null;
  /** The chart's own bars, which scripts mark and colour. */
  main: ChartBars;
}

/** Where an indicator's own pane sits on the chart, in pixels. */
export interface PaneBox {
  key: string;
  top: number;
  height: number;
}

/** The price pane is this many times as tall as an indicator pane until the user drags them. */
const MAIN_STRETCH = 3;
const CLEAR = 'rgba(0, 0, 0, 0)';
const DASH_STYLES: Record<Dash, LineStyle> = { solid: LineStyle.Solid, dashed: LineStyle.Dashed, dotted: LineStyle.Dotted };

/** Series options of a plot's look. */
function plotOptions(look: PlotLook, visible: boolean) {
  // Pivot levels reach far past the market: scaling to them would flatten the candles.
  const base = { visible: visible && !look.hidden, priceLineVisible: false, ...(look.tag === undefined ? {} : { autoscaleInfoProvider: () => null, crosshairMarkerVisible: false }) };
  switch (look.kind) {
    case 'histogram':
      return { ...base, color: look.color, base: 0 };
    case 'area':
      return { ...base, lineColor: look.color, topColor: alpha(look.color, 0.24), bottomColor: alpha(look.color, 0.02), lineWidth: look.width, lineStyle: DASH_STYLES[look.dash], crosshairMarkerRadius: 3 };
    case 'dots':
      return { ...base, color: look.color, lineVisible: false, pointMarkersVisible: true, pointMarkersRadius: look.width / 2 + 0.75, crosshairMarkerVisible: false };
    case 'line':
    case 'step':
      return {
        ...base,
        color: look.color,
        lineWidth: look.width,
        lineStyle: DASH_STYLES[look.dash],
        lineType: look.kind === 'step' ? LineType.WithSteps : LineType.Simple,
        crosshairMarkerRadius: 3,
      };
  }
}

const SERIES_OF = { line: LineSeries, step: LineSeries, dots: LineSeries, histogram: HistogramSeries, area: AreaSeries } as const;

/** The colour of each point of a plot that follows its value or another output, or `null` for one colour. */
function toneOf(look: PlotLook, series: IndicatorSeries, all: readonly IndicatorSeries[]): ((i: number) => string) | null {
  const { values } = series;
  if (look.toneBy !== undefined) {
    const by = all.find((s) => s.name === look.toneBy)?.values;
    if (by === undefined) return null;
    // The segment that joins the end of one trend to the start of the next is left out.
    return (i) => {
      const next = by[i + 1];
      if (next !== undefined && !Number.isNaN(next) && Math.sign(next) !== Math.sign(by[i] ?? 0)) return CLEAR;
      return (by[i] ?? 0) >= 0 ? PALETTE.up : PALETTE.down;
    };
  }
  // A level ends where the next period's begins.
  if (look.tag !== undefined) return (i) => (values[i + 1] === undefined || Object.is(values[i + 1], values[i]) ? look.color : CLEAR);
  if (look.tone === undefined) return null;
  const rising = (i: number) => !((values[i] ?? 0) < (values[i - 1] ?? Number.NEGATIVE_INFINITY));
  if (look.tone === 'rising') return (i) => (rising(i) ? PALETTE.up : PALETTE.down);
  return (i) => {
    const up = (values[i] ?? 0) >= 0;
    return alpha(up ? PALETTE.up : PALETTE.down, up === rising(i) ? 0.95 : 0.45);
  };
}

/** The inputs of a visible range profile as its primitive takes them. */
function profileSettings({ params }: ChartIndicator): ProfileSettings {
  return { rows: Number(params.rows), valueArea: Number(params.value_area), width: Number(params.width), side: params.side === 'left' ? 'left' : 'right' };
}

export class IndicatorLayer {
  private entries: Entry[] = [];
  private structure = '';
  private style = '';
  private readonly heights = new Map<string, number>();
  private readonly marks: ISeriesMarkersPluginApi<Time>;
  /** An unseen series under everything on the price, for what scripts draw behind the candles. */
  private floor: ISeriesApi<'Line'> | null = null;

  constructor(
    private readonly chart: IChartApi,
    private readonly main: ISeriesApi<SeriesType>,
  ) {
    this.marks = createSeriesMarkers(main, []);
  }

  /** Draws `indicators` over bars at `times`; returns whether panes were added, removed or reordered. */
  set(indicators: readonly ChartIndicator[], times: readonly number[], stepMs: number, options: LayerOptions): boolean {
    const shown = times.length === 0 ? [] : indicators;
    const structure = JSON.stringify(shown.map((i) => (i.script === undefined ? [i.key, i.spec.id, i.series.map((s) => [s.name, i.look.plots[s.name]?.kind])] : [i.key, 'script', i.spec.overlay])));
    const rebuilt = structure !== this.structure;
    if (rebuilt) {
      this.structure = structure;
      this.rebuild(shown);
    }
    const style = JSON.stringify([options.labels, options.priceDecimals, shown.map((i) => (i.script === undefined ? [i.look, i.hidden] : [i.hidden, i.script.format, i.script.precision]))]);
    const restyle = rebuilt || style !== this.style;
    this.style = style;
    shown.forEach((indicator, k) => {
      const entry = this.entries[k];
      if (entry === undefined) return;
      if (entry.script !== null) {
        this.drawScript(entry.script, indicator, times, options, restyle);
        return;
      }
      this.draw(entry, indicator, times, stepMs, options, restyle);
      entry.profile?.set(options.bars, indicator.hidden ? null : profileSettings(indicator));
    });
    if (this.floor !== null) {
      // Another chart type puts its series at the bottom.
      if (this.floor.seriesOrder() !== 0) this.floor.setSeriesOrder(0);
      // The price scale writes its labels like the lowest series.
      const { priceFormat } = this.main.options();
      if (this.floor.options().priceFormat !== priceFormat) this.floor.applyOptions({ priceFormat });
    }
    this.mark(shown, times, options.priceDecimals);
    return rebuilt;
  }

  /** The indicator a series on the chart belongs to. */
  keyOf(series: unknown): string | null {
    return this.entries.find((e) => e.plots.some((p) => p.api === series))?.key ?? null;
  }

  /** The indicator whose own pane has this index. */
  keyAt(pane: number): string | null {
    return this.entries.find((e) => e.own && this.paneOf(e)?.paneIndex() === pane)?.key ?? null;
  }

  /** The explanation a script gives for what is under a pixel of a pane. */
  tipAt(pane: number, x: number, y: number): string | null {
    for (const entry of this.entries.toReversed()) {
      const { script } = entry;
      const tip = pane === 0 ? (script?.price.tipAt(x, y) ?? script?.under.tipAt(x, y) ?? null) : this.paneOf(entry)?.paneIndex() === pane ? (script?.own?.painter.tipAt(x, y) ?? null) : null;
      if (tip !== null) return tip;
    }
    return null;
  }

  private paneOf(entry: Entry) {
    return entry.own ? (entry.script?.own?.anchor ?? entry.plots[0]?.api)?.getPane() : undefined;
  }

  /** Every own pane's box, measured against `container`. */
  boxes(container: HTMLElement): PaneBox[] {
    const top = container.getBoundingClientRect().top;
    return this.entries.flatMap((entry) => {
      const rect = this.paneOf(entry)?.getHTMLElement()?.getBoundingClientRect();
      return rect === undefined ? [] : [{ key: entry.key, top: Math.round(rect.top - top), height: Math.round(rect.height) }];
    });
  }

  /** The panes' elements, to watch their size. */
  elements(): HTMLElement[] {
    return this.chart.panes().flatMap((pane) => pane.getHTMLElement() ?? []);
  }

  private rebuild(indicators: readonly ChartIndicator[]): void {
    if (this.entries.some((e) => e.own)) this.heights.set('', this.chart.panes()[0]?.getStretchFactor() ?? MAIN_STRETCH);
    for (const entry of this.entries) {
      const pane = this.paneOf(entry);
      if (pane !== undefined) this.heights.set(entry.key, pane.getStretchFactor());
    }
    for (const entry of this.entries) {
      for (const plot of entry.plots) this.chart.removeSeries(plot.api);
      if (entry.profile !== null) this.main.detachPrimitive(entry.profile);
      if (entry.script === null) continue;
      this.main.detachPrimitive(entry.script.price);
      this.floor?.detachPrimitive(entry.script.under);
      if (entry.script.own !== null) this.chart.removeSeries(entry.script.own.anchor);
    }
    while (this.chart.panes().length > 1) this.chart.removePane(this.chart.panes().length - 1);
    let next = 1;
    this.entries = indicators.map((indicator) => {
      const own = !drawsOnPrice(indicator.spec);
      if (indicator.spec.category === 'pattern') return { key: indicator.key, own, plots: [], decor: null, profile: null, script: null };
      if (indicator.spec.id === VISIBLE_PROFILE.id) {
        const profile = new VisibleProfile();
        this.main.attachPrimitive(profile);
        return { key: indicator.key, own, plots: [], decor: null, profile, script: null };
      }
      const pane = own ? next++ : 0;
      if (indicator.script !== undefined) return { key: indicator.key, own, plots: [], decor: null, profile: null, script: this.addScript(own ? pane : null) };
      const plots = indicator.series.flatMap((series): Plot[] => {
        const look = indicator.look.plots[series.name];
        return look === undefined || look.mark !== undefined ? [] : [{ output: series.name, api: this.chart.addSeries(SERIES_OF[look.kind], {}, pane), look, drawn: undefined }];
      });
      const { levels, zone, fills } = indicator.look;
      const decor = levels.length > 0 || zone !== null || fills.length > 0 || plots.some((p) => p.look.tag !== undefined) ? new IndicatorDecor() : null;
      if (decor !== null) plots[0]?.api.attachPrimitive(decor);
      return { key: indicator.key, own, plots, decor, profile: null, script: null };
    });
    // A pane starts with the price pane's scale options: an oscillator is neither inverted nor logarithmic with it.
    for (let pane = 1; pane < next; pane += 1) {
      this.chart.priceScale('right', pane).applyOptions({ mode: PriceScaleMode.Normal, invertScale: false, autoScale: true, scaleMargins: { top: 0.14, bottom: 0.08 } });
    }
    if (next > 1) {
      this.chart.panes()[0]?.setStretchFactor(this.heights.get('') ?? MAIN_STRETCH);
      for (const entry of this.entries) this.paneOf(entry)?.setStretchFactor(this.heights.get(entry.key) ?? 1);
    }
  }

  /** Puts a script on the chart, over the price or with a pane of its own. */
  private addScript(pane: number | null): ScriptParts {
    const price = new ScriptPrimitive('price');
    const under = new ScriptPrimitive('under');
    this.main.attachPrimitive(price);
    this.floor ??= this.chart.addSeries(LineSeries, { lineVisible: false, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null }, 0);
    this.floor.attachPrimitive(under);
    if (pane === null) return { price, under, own: null };
    const painter = new ScriptPrimitive('own');
    const anchor = this.chart.addSeries(
      LineSeries,
      {
        color: CLEAR,
        lineVisible: false,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        // The scale fits what the script paints, not the points that hold the pane open.
        autoscaleInfoProvider: (original: () => unknown) => {
          original();
          return painter.scale();
        },
      },
      pane,
    );
    anchor.attachPrimitive(painter);
    return { price, under, own: { painter, anchor, until: null } };
  }

  private drawScript(parts: ScriptParts, indicator: ChartIndicator, times: readonly number[], options: LayerOptions, restyle: boolean): void {
    const { script, hidden } = indicator;
    const format = valueFormatter(indicator, options.priceDecimals);
    const view = script?.scene == null || hidden || options.index === null ? null : { scene: script.scene, shift: script.shift, index: options.index, bars: options.main };
    parts.price.set(view === null ? null : { ...view, label: null });
    parts.under.set(view === null || !view.scene.behind ? null : { ...view, label: null });
    if (parts.own === null) return;
    const { painter, anchor } = parts.own;
    if (restyle) anchor.applyOptions({ priceFormat: scaleFormat(format, options.priceDecimals) });
    const [first, last] = [times[0], times.at(-1)];
    if (first !== undefined && last !== undefined && last !== parts.own.until) {
      // One point at each end: the scale needs a point to the right of whatever is on screen.
      if (parts.own.until === null || last < parts.own.until) anchor.setData([...new Set([first, last])].map((time) => ({ time: toChartTime(time), value: 0 })));
      else anchor.update({ time: toChartTime(last), value: 0 });
      parts.own.until = last;
    }
    painter.set(view === null ? null : { ...view, label: options.labels ? format : null });
  }

  private draw(entry: Entry, indicator: ChartIndicator, times: readonly number[], stepMs: number, options: LayerOptions, restyle: boolean): void {
    const visible = !indicator.hidden;
    const format = restyle && entry.own ? scaleFormat(valueFormatter(indicator, options.priceDecimals), options.priceDecimals) : null;
    for (const plot of entry.plots) {
      const series = indicator.series.find((s) => s.name === plot.output);
      const look = indicator.look.plots[plot.output];
      if (series === undefined || look === undefined) continue;
      const tone = toneOf(look, series, indicator.series);
      if (restyle) {
        plot.api.applyOptions({ ...plotOptions(look, visible), lastValueVisible: options.labels && entry.own && visible && !look.hidden, ...(format === null ? {} : { priceFormat: format }) });
        // Colours that belong to points, now or before, are part of the data.
        if (tone !== null || plot.look.tone !== undefined || plot.look.toneBy !== undefined || plot.look.tag !== undefined) plot.drawn = undefined;
        plot.look = look;
      }
      // A trend that turns, or a new level, also recolours the bar before it, which is drawn already.
      const turned = (look.toneBy !== undefined && this.turned(look.toneBy, indicator.series, times.length)) || (look.tag !== undefined && series.values.at(-1) !== series.values.at(-2));
      const from = turned ? null : changedFrom(plot.drawn, series, times);
      if (from === null) plot.api.setData(toLineData(series, times, stepMs, tone));
      else {
        const tail = toLineData({ ...series, values: series.values.slice(from) }, times.slice(from), stepMs, tone === null ? null : (i) => tone(i + from));
        for (const point of tail) plot.api.update(point);
      }
      plot.drawn = { series, times };
    }
    const { levels, zone, fills, plots } = indicator.look;
    entry.decor?.setScene({
      levels,
      zone,
      zoneColor: Object.values(plots)[0]?.color ?? PALETTE.muted,
      fills: fills.flatMap(({ a, b, signed }) => {
        const [one, two] = [a, b].map((name) => indicator.series.find((s) => s.name === name));
        const color = plots[a]?.color ?? PALETTE.muted;
        return one === undefined || two === undefined || plots[a]?.hidden === true || plots[b]?.hidden === true ? [] : [{ a: one, b: two, color, signed }];
      }),
      tags: indicator.series.flatMap((s) => {
        const plot = plots[s.name];
        return plot?.tag === undefined || plot.hidden ? [] : [{ series: s, text: plot.tag, color: plot.color }];
      }),
      visible,
    });
  }

  /** Whether the newest two bars have different signs of `output`. */
  private turned(output: string, all: readonly IndicatorSeries[], count: number): boolean {
    const by = all.find((s) => s.name === output)?.values;
    return by !== undefined && Math.sign(by[count - 1] ?? 0) !== Math.sign(by[count - 2] ?? 0);
  }

  /** Marks on the bars: candlestick patterns, and the swing points of fractals and pivots. */
  private mark(indicators: readonly ChartIndicator[], times: readonly number[], decimals: number): void {
    const marks: SeriesMarker<Time>[] = [];
    const price = priceFormatter(decimals);
    for (const { spec, series, look, hidden, script } of indicators) {
      if (hidden || script !== undefined) continue;
      for (const { name, offset, values } of series) {
        const plot = look.plots[name];
        const mark = plot?.mark;
        if (plot === undefined || mark === undefined || plot.hidden) continue;
        const above = mark.side === 'above';
        values.forEach((value, i) => {
          const time = times[i + offset];
          if (time === undefined || Number.isNaN(value)) return;
          marks.push({ time: toChartTime(time), position: above ? 'aboveBar' : 'belowBar', shape: above ? 'arrowDown' : 'arrowUp', color: plot.color, size: mark.priced ? 0 : 0.6, ...(mark.priced ? { text: price(value) } : {}) });
        });
      }
      const values = spec.category === 'pattern' ? series[0]?.values : undefined;
      if (values === undefined) continue;
      const text = PATTERN_MARKS[spec.id] ?? spec.name;
      values.forEach((value, i) => {
        const time = times[i];
        if (time === undefined || !(Math.abs(value) > 0)) return;
        const up = value > 0;
        const neutral = spec.id === 'cdl_doji';
        marks.push({
          time: toChartTime(time),
          position: up ? 'belowBar' : 'aboveBar',
          shape: neutral ? 'circle' : up ? 'arrowUp' : 'arrowDown',
          color: neutral ? PALETTE.muted : up ? PALETTE.up : PALETTE.down,
          text,
        });
      });
    }
    marks.sort((a, b) => (a.time as number) - (b.time as number));
    this.marks.setMarkers(marks);
  }
}
