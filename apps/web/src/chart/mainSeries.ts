/**
 * How each chart type draws the bars. Plain candles are the pane's own candlestick series; every
 * other type adds a second series under it, and the candles stay on the chart unseen, because
 * the drawings, sessions, markers and price lines belong to them.
 */

import type { NormalizedBar } from '@quantterminal/sdk';
import {
  AreaSeries,
  BarSeries,
  BaselineSeries,
  CandlestickSeries,
  LineSeries,
  LineType,
  type IChartApi,
  type ISeriesApi,
  type SeriesDataItemTypeMap,
  type SeriesType,
  type UTCTimestamp,
} from 'lightweight-charts';

import type { BarStyle } from '../scripts/paintPlots.ts';
import { alpha, neutralsOn } from '../ui/palette.ts';
import { hasRisen, toChartTime, type CandlePaint } from './adapters.ts';
import { heikinAshi, heikinAshiNext, type HeikinAshiBar } from './heikinAshi.ts';
import { PRICE_SHAPES, PriceSeries, type PriceShape } from './priceSeries.ts';
import type { ChartSettings } from './settings.ts';
import type { ChartType } from './types.ts';

type Point = SeriesDataItemTypeMap<UTCTimestamp>[SeriesType];
type Colors = Pick<ChartSettings, 'upColor' | 'downColor' | 'bodies' | 'wicks' | 'borders' | 'borderUpColor' | 'borderDownColor' | 'wickUpColor' | 'wickDownColor' | 'colorBy' | 'background'>;

/** The settings the main series is drawn with, to tell when it has to be drawn again. */
export const SERIES_KEYS = ['upColor', 'downColor', 'bodies', 'wicks', 'borders', 'borderUpColor', 'borderDownColor', 'wickUpColor', 'wickDownColor', 'colorBy', 'background'] as const satisfies readonly (keyof Colors)[];

const CLEAR = 'rgba(0, 0, 0, 0)';
const QUIET = { priceLineVisible: false, lastValueVisible: false };

const isShape = (type: ChartType): type is PriceShape => (PRICE_SHAPES as readonly string[]).includes(type);

/** Chart types drawn by the pane's own candles: bricks are candles whose bars come from price moves. */
export const usesCandles = (type: ChartType): boolean => type === 'candles' || type === 'renko' || type === 'line_break' || type === 'range_bars';

/** How a chart type draws its bars, for the scripts that colour them; `null` for lines, areas and columns. */
export function barStyle(type: ChartType): BarStyle | null {
  if (usesCandles(type) || type === 'heikin_ashi') return 'candle';
  return type === 'hollow' ? 'hollow' : type === 'bars' ? 'bar' : null;
}

/** Colours of a candle that rose or fell. A border without a colour of its own is a lighter shade of the body, or the body's own colour where no body is drawn. */
export function candlePaint(c: Colors, rose: boolean): CandlePaint {
  const [body, border, wick] = rose ? [c.upColor, c.borderUpColor, c.wickUpColor] : [c.downColor, c.borderDownColor, c.wickDownColor];
  return { color: c.bodies ? body : CLEAR, borderColor: c.borders ? (border ?? (c.bodies ? lighter(body) : body)) : body, wickColor: wick ?? body };
}

/** Candlestick options of the user's colours. */
export function candleColors(colors: Colors, type: ChartType = 'candles') {
  const [up, down] = [candlePaint(colors, true), candlePaint(colors, false)];
  return {
    upColor: up.color,
    downColor: down.color,
    wickVisible: colors.wicks && type !== 'renko' && type !== 'line_break',
    wickUpColor: up.wickColor,
    wickDownColor: down.wickColor,
    borderVisible: colors.borders,
    borderUpColor: up.borderColor,
    borderDownColor: down.borderColor,
  };
}

/** `hex` moved a third of the way to white, for borders that show on their own body. */
function lighter(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const channel = (shift: number) => Math.round(((n >> shift) & 255) * 0.67 + 255 * 0.33);
  return `#${[16, 8, 0].map((s) => channel(s).toString(16).padStart(2, '0')).join('')}`;
}

/** The second series of a chart type, with its data. */
export class DisplaySeries {
  readonly api: ISeriesApi<SeriesType>;
  private readonly ha: HeikinAshiBar[] = [];
  private last: NormalizedBar | undefined;
  /** The bar before `last`. */
  private before: NormalizedBar | undefined;
  /** The colour of the price line and its label, where the newest bar has none of its own to give them. */
  private lineColor = '';
  private base = 0;

  constructor(
    private readonly chart: IChartApi,
    readonly type: ChartType,
    private colors: Colors,
    boxSize: number,
  ) {
    this.api = this.create(boxSize);
    this.api.setSeriesOrder(0);
  }

  /** Lines of one colour are drawn in what can be read on the background. */
  private get ink(): string {
    return neutralsOn(this.colors.background).ink;
  }

  remove(): void {
    this.chart.removeSeries(this.api);
  }

  setData(bars: readonly NormalizedBar[]): void {
    if (this.type === 'heikin_ashi') this.ha.splice(0, this.ha.length, ...heikinAshi(bars));
    this.api.setData(
      this.type === 'heikin_ashi'
        ? this.ha.map((b, i) => this.averaged(b, this.ha[i - 1]))
        : bars.map((bar, i) => this.point(bar, bars[i - 1])),
    );
    this.last = bars.at(-1);
    this.before = bars.at(-2);
    this.tint();
  }

  /** Draws the newest bar, forming or new. */
  update(bar: NormalizedBar): void {
    if (this.last !== undefined && bar.ts_open < this.last.ts_open) return;
    if (this.last !== undefined && bar.ts_open > this.last.ts_open) this.before = this.last;
    this.last = bar;
    if (this.type === 'heikin_ashi') {
      if (this.ha.at(-1)?.ts_open === bar.ts_open) this.ha.pop();
      const next = heikinAshiNext(bar, this.ha.at(-1));
      this.ha.push(next);
      this.api.update(this.averaged(next, this.ha.at(-2)));
    } else this.api.update(this.point(bar, this.before));
    this.tint();
  }

  /** The price label takes the colour of the newest bar. A custom series has one colour, a hollow or a hidden body none, so it is told. */
  private tint(): void {
    const { type } = this;
    const bar = type === 'heikin_ashi' ? this.ha.at(-1) : this.last;
    if (bar === undefined || (type !== 'hollow' && type !== 'heikin_ashi' && !isShape(type))) return;
    const before = type === 'heikin_ashi' ? this.ha.at(-2) : this.before;
    const own = type === 'kagi' || type === 'point_figure';
    const always = type === 'hollow' || type === 'columns';
    const rose = hasRisen(bar, before, own ? 'open' : always ? 'previous' : this.colors.colorBy);
    const color = type === 'hlc_area' ? this.ink : rose ? this.colors.upColor : this.colors.downColor;
    if (color === this.lineColor) return;
    this.lineColor = color;
    this.api.applyOptions({ priceLineColor: color });
  }

  /** The colour of the label at the newest price, for what stands beside it; `null` where it is that of the bar. */
  labelColor(price: number): string | null {
    const { type, colors } = this;
    if (type === 'baseline') return price >= this.base ? colors.upColor : colors.downColor;
    if (type === 'line' || type === 'line_markers' || type === 'step' || type === 'area') return this.ink;
    return this.lineColor === '' ? null : this.lineColor;
  }

  /** The close a baseline chart is compared with: the first bar on screen. */
  setBase(price: number): void {
    this.base = price;
    if (this.type === 'baseline') this.api.applyOptions({ baseValue: { type: 'price', price } });
  }

  /** A Heikin Ashi candle, which compares its own averaged closes. */
  private averaged(bar: HeikinAshiBar, before: HeikinAshiBar | undefined): Point {
    const { open, high, low, close } = bar;
    return { time: toChartTime(bar.ts_open), open, high, low, close, ...(this.colors.colorBy === 'previous' ? candlePaint(this.colors, hasRisen(bar, before, 'previous')) : {}) };
  }

  private point(bar: NormalizedBar, before: NormalizedBar | undefined): Point {
    const time = toChartTime(bar.ts_open);
    const { open, high, low, close } = bar;
    if (isShape(this.type)) return { time, open, high, low, close, volume: bar.volume } as Point;
    const rose = hasRisen(bar, before, this.colors.colorBy);
    if (this.type === 'bars') return { time, open, high, low, close, color: rose ? this.colors.upColor : this.colors.downColor };
    if (this.type === 'high_low') return { time, open: rose ? low : high, high, low, close: rose ? high : low };
    if (this.type === 'hollow') {
      // Colour says how the bar closed against the one before, a filled body that it closed below its open.
      const c = this.colors;
      const up = hasRisen(bar, before, 'previous');
      const { color, wickColor } = candlePaint(c, up);
      const border = c.borders ? (up ? c.borderUpColor : c.borderDownColor) : null;
      return { time, open, high, low, close, color: close >= open ? CLEAR : color, borderColor: border ?? (up ? c.upColor : c.downColor), wickColor };
    }
    return { time, value: close };
  }

  private create(boxSize: number): ISeriesApi<SeriesType> {
    const { chart, type, colors } = this;
    const line = { ...QUIET, lineWidth: 2, crosshairMarkerRadius: 3 } as const;
    if (isShape(type)) return chart.addCustomSeries(new PriceSeries(), { ...QUIET, shape: type, upColor: colors.upColor, downColor: colors.downColor, lineColor: this.ink, colorBy: colors.colorBy, boxSize });
    switch (type) {
      case 'bars':
        return chart.addSeries(BarSeries, { upColor: colors.upColor, downColor: colors.downColor, thinBars: false, ...QUIET });
      case 'line_markers':
        return chart.addSeries(LineSeries, { color: this.ink, pointMarkersVisible: true, pointMarkersRadius: 3, ...line });
      case 'step':
        return chart.addSeries(LineSeries, { color: this.ink, lineType: LineType.WithSteps, ...line });
      case 'area':
        return chart.addSeries(AreaSeries, { lineColor: this.ink, topColor: alpha(this.ink, 0.16), bottomColor: alpha(this.ink, 0), ...line });
      case 'baseline':
        return chart.addSeries(BaselineSeries, {
          topLineColor: colors.upColor,
          topFillColor1: alpha(colors.upColor, 0.26),
          topFillColor2: alpha(colors.upColor, 0.03),
          bottomLineColor: colors.downColor,
          bottomFillColor1: alpha(colors.downColor, 0.03),
          bottomFillColor2: alpha(colors.downColor, 0.26),
          ...line,
        });
      case 'heikin_ashi':
        return chart.addSeries(CandlestickSeries, { ...candleColors(colors), ...QUIET });
      case 'hollow':
        return chart.addSeries(CandlestickSeries, { ...candleColors(colors), borderVisible: true, ...QUIET });
      case 'high_low':
        return chart.addSeries(CandlestickSeries, { ...candleColors({ ...colors, bodies: true }), wickVisible: false, borderVisible: false, ...QUIET });
      default:
        return chart.addSeries(LineSeries, { color: this.ink, ...line });
    }
  }
}
