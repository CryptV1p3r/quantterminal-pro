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
import { alpha, PALETTE } from '../ui/palette.ts';
import { toChartTime } from './adapters.ts';
import { heikinAshi, heikinAshiNext, type HeikinAshiBar } from './heikinAshi.ts';
import { PRICE_SHAPES, PriceSeries, type PriceShape } from './priceSeries.ts';
import type { ChartSettings } from './settings.ts';
import type { ChartType } from './types.ts';

type Point = SeriesDataItemTypeMap<UTCTimestamp>[SeriesType];
type Colors = Pick<ChartSettings, 'upColor' | 'downColor' | 'wicks' | 'borders'>;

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

/** Candlestick options of the user's colours. */
export function candleColors({ upColor, downColor, wicks, borders }: Colors, type: ChartType = 'candles') {
  const wick = wicks && type !== 'renko' && type !== 'line_break';
  return {
    upColor,
    downColor,
    wickVisible: wick,
    wickUpColor: upColor,
    wickDownColor: downColor,
    borderVisible: borders,
    borderUpColor: borders ? lighter(upColor) : upColor,
    borderDownColor: borders ? lighter(downColor) : downColor,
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

  constructor(
    private readonly chart: IChartApi,
    readonly type: ChartType,
    private colors: Colors,
    boxSize: number,
  ) {
    this.api = this.create(boxSize);
    this.api.setSeriesOrder(0);
  }

  remove(): void {
    this.chart.removeSeries(this.api);
  }

  setData(bars: readonly NormalizedBar[]): void {
    if (this.type === 'heikin_ashi') this.ha.splice(0, this.ha.length, ...heikinAshi(bars));
    this.api.setData(
      this.type === 'heikin_ashi'
        ? this.ha.map((b) => ({ time: toChartTime(b.ts_open), open: b.open, high: b.high, low: b.low, close: b.close }))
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
      this.api.update({ time: toChartTime(bar.ts_open), open: next.open, high: next.high, low: next.low, close: next.close });
      return;
    }
    this.api.update(this.point(bar, this.before));
    this.tint();
  }

  /** A hollow body is see-through and a custom series has one colour, neither of which may reach the price label. */
  private tint(): void {
    if (this.last === undefined || (this.type !== 'hollow' && !isShape(this.type))) return;
    const { close, open } = this.last;
    const rose = close >= (this.type === 'kagi' || this.type === 'point_figure' ? open : (this.before?.close ?? open));
    const color = this.type === 'hlc_area' ? PALETTE.ink : rose ? this.colors.upColor : this.colors.downColor;
    if (color === this.lineColor) return;
    this.lineColor = color;
    this.api.applyOptions({ priceLineColor: color });
  }

  /** The close a baseline chart is compared with: the first bar on screen. */
  setBase(price: number): void {
    if (this.type === 'baseline') this.api.applyOptions({ baseValue: { type: 'price', price } });
  }

  private point(bar: NormalizedBar, before: NormalizedBar | undefined): Point {
    const time = toChartTime(bar.ts_open);
    const { open, high, low, close } = bar;
    if (isShape(this.type)) return { time, open, high, low, close, volume: bar.volume } as Point;
    if (this.type === 'bars') return { time, open, high, low, close };
    if (this.type === 'high_low') return { time, open: close >= open ? low : high, high, low, close: close >= open ? high : low };
    if (this.type === 'hollow') {
      // Colour says how the bar closed against the one before, a filled body that it closed below its open.
      const color = close >= (before?.close ?? open) ? this.colors.upColor : this.colors.downColor;
      return { time, open, high, low, close, color: close >= open ? CLEAR : color, borderColor: color, wickColor: color };
    }
    return { time, value: close };
  }

  private create(boxSize: number): ISeriesApi<SeriesType> {
    const { chart, type, colors } = this;
    const line = { ...QUIET, lineWidth: 2, crosshairMarkerRadius: 3 } as const;
    if (isShape(type)) return chart.addCustomSeries(new PriceSeries(), { ...QUIET, shape: type, upColor: colors.upColor, downColor: colors.downColor, boxSize });
    switch (type) {
      case 'bars':
        return chart.addSeries(BarSeries, { upColor: colors.upColor, downColor: colors.downColor, thinBars: false, ...QUIET });
      case 'line_markers':
        return chart.addSeries(LineSeries, { color: PALETTE.ink, pointMarkersVisible: true, pointMarkersRadius: 3, ...line });
      case 'step':
        return chart.addSeries(LineSeries, { color: PALETTE.ink, lineType: LineType.WithSteps, ...line });
      case 'area':
        return chart.addSeries(AreaSeries, { lineColor: PALETTE.ink, topColor: alpha(PALETTE.ink, 0.16), bottomColor: alpha(PALETTE.ink, 0), ...line });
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
        return chart.addSeries(CandlestickSeries, { ...candleColors(colors), wickVisible: false, borderVisible: false, ...QUIET });
      default:
        return chart.addSeries(LineSeries, { color: PALETTE.ink, ...line });
    }
  }
}
