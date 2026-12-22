/** How a chart draws its bars, and how its price scale reads. */

/** Chart types in menu order; the groups are {@link CHART_TYPE_GROUPS}. */
export const CHART_TYPES = [
  'bars',
  'candles',
  'hollow',
  'volume_candles',
  'heikin_ashi',
  'line',
  'line_markers',
  'step',
  'area',
  'hlc_area',
  'baseline',
  'columns',
  'high_low',
  'renko',
  'line_break',
  'range_bars',
  'kagi',
  'point_figure',
] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export const CHART_TYPE_LABELS: Record<ChartType, string> = {
  bars: 'Bars',
  candles: 'Candles',
  hollow: 'Hollow candles',
  volume_candles: 'Volume candles',
  heikin_ashi: 'Heikin Ashi',
  line: 'Line',
  line_markers: 'Line with markers',
  step: 'Step line',
  area: 'Area',
  hlc_area: 'HLC area',
  baseline: 'Baseline',
  columns: 'Columns',
  high_low: 'High-low',
  renko: 'Renko',
  line_break: 'Line break',
  range_bars: 'Range bars',
  kagi: 'Kagi',
  point_figure: 'Point and figure',
};

/** The menu's groups: bars and candles, lines and areas, and charts built from price moves instead of time. */
export const CHART_TYPE_GROUPS: readonly (readonly ChartType[])[] = [
  ['bars', 'candles', 'hollow', 'volume_candles', 'heikin_ashi'],
  ['line', 'line_markers', 'step', 'area', 'hlc_area', 'baseline'],
  ['columns', 'high_low'],
  ['renko', 'line_break', 'range_bars', 'kagi', 'point_figure'],
];

/** Chart types whose bars are built from price moves: a new brick, not a new minute, moves the chart on. */
export const PRICE_DRIVEN = ['renko', 'line_break', 'range_bars', 'kagi', 'point_figure'] as const satisfies readonly ChartType[];
export type PriceDrivenType = (typeof PRICE_DRIVEN)[number];

export const isPriceDriven = (type: ChartType): type is PriceDrivenType => (PRICE_DRIVEN as readonly string[]).includes(type);

export const SCALE_MODES = ['normal', 'log', 'percent', 'indexed'] as const;
export type ScaleMode = (typeof SCALE_MODES)[number];

export const SCALE_LABELS: Record<ScaleMode, string> = { normal: 'Regular', log: 'Logarithmic', percent: 'Percent', indexed: 'Indexed to 100' };

/** A pane's price scale. */
export interface PriceScale {
  mode: ScaleMode;
  inverted: boolean;
}

export const NORMAL_SCALE: PriceScale = { mode: 'normal', inverted: false };
