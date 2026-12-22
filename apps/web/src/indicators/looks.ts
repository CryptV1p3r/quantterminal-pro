/**
 * How each indicator of the Rust catalog looks on a chart when nobody has changed it: which
 * outputs are lines, histograms or dots, the levels an oscillator is read against, the bands that
 * are filled, and the short name its legend row shows. An indicator without an entry is a plain
 * line per output, so new catalog entries work before they get a look of their own.
 */

import type { IndicatorSpec } from '@quantterminal/quant-wasm';

import { PALETTE, SERIES_COLORS } from '../ui/palette.ts';

/** What an output is drawn as. */
export const PLOT_KINDS = ['line', 'step', 'histogram', 'area', 'dots'] as const;
export type PlotKind = (typeof PLOT_KINDS)[number];

export const PLOT_LABELS: Record<PlotKind, string> = { line: 'Line', step: 'Step line', histogram: 'Columns', area: 'Area', dots: 'Dots' };

export const DASHES = ['solid', 'dashed', 'dotted'] as const;
export type Dash = (typeof DASHES)[number];

export type LineWidth = 1 | 2 | 3 | 4;

/** How one output is drawn. */
export interface PlotLook {
  kind: PlotKind;
  color: string;
  width: LineWidth;
  dash: Dash;
  hidden: boolean;
  /**
   * Colour by the value instead of one colour: `momentum` is green above zero and red below, paler
   * while it shrinks (MACD); `rising` is green on a higher value than the bar before (Awesome Oscillator).
   */
  tone?: 'momentum' | 'rising';
  /** Colour by the sign of another output (Supertrend by its direction). */
  toneBy?: string;
  /** A level that holds through a period (pivot points): its pieces are not joined, and each starts with this name. */
  tag?: string;
  /** Marks above or below the bars it belongs to instead of a line, with its price when `priced` (swing points). */
  mark?: { side: 'above' | 'below'; priced: boolean };
}

/** A horizontal line an oscillator is read against. */
export interface Level {
  value: number;
  /** The middle of the range is fainter than its bounds. */
  faint?: boolean;
}

/** A filled area between two outputs. */
export interface BandFill {
  a: string;
  b: string;
  /** Green where `a` is above `b` and red below (Ichimoku's cloud), instead of the colour of `a`. */
  signed: boolean;
}

export interface IndicatorLook {
  short: string;
  plots: Record<string, PlotLook>;
  levels: readonly Level[];
  /** The two levels with a tint between them. */
  zone: readonly [number, number] | null;
  fills: readonly BandFill[];
}

interface Entry {
  short?: string;
  /** Output colours that do not follow the hand-out order. */
  plots?: Record<string, Partial<PlotLook>>;
  levels?: readonly Level[];
  zone?: readonly [number, number];
  fills?: readonly BandFill[];
  /** Outputs that are not prices or readings of their own: a direction, or the age of a point. */
  internal?: readonly string[];
}

const bounds = (low: number, high: number, middle?: number): Pick<Entry, 'levels' | 'zone'> => ({
  levels: [{ value: high }, ...(middle === undefined ? [] : [{ value: middle, faint: true }]), { value: low }],
  zone: [low, high],
});
const ZERO: Pick<Entry, 'levels'> = { levels: [{ value: 0, faint: true }] };
const [AMBER, BLUE, VIOLET, TEAL, PINK] = SERIES_COLORS;
/** Bands share one colour: three hues for one channel say nothing. */
const channel = (color: string, middle = 'middle'): Pick<Entry, 'plots' | 'fills'> => ({
  plots: { upper: { color }, [middle]: { color: AMBER }, lower: { color } },
  fills: [{ a: 'upper', b: 'lower', signed: false }],
});

/** The stop of a long position is green below the price, that of a short one red above it. */
const STOPS: Record<string, Partial<PlotLook>> = { long: { color: PALETTE.up }, short: { color: PALETTE.down } };
const SWINGS = (priced: boolean): Record<string, Partial<PlotLook>> => ({
  high: { color: PALETTE.down, mark: { side: 'above', priced } },
  low: { color: PALETTE.up, mark: { side: 'below', priced } },
});

const LOOKS: Record<string, Entry> = {
  bbands: { short: 'BB', ...channel(BLUE) },
  accbands: { short: 'ACCB', ...channel(TEAL) },
  keltner: { short: 'KC', ...channel(BLUE) },
  donchian: { short: 'DC', ...channel(BLUE) },
  envelopes: { short: 'ENV', ...channel(TEAL) },
  linreg_channel: { short: 'LinReg', ...channel(BLUE) },
  vwap: { short: 'VWAP', ...channel(TEAL, 'vwap'), plots: { upper: { color: TEAL }, vwap: { color: BLUE, width: 2 }, lower: { color: TEAL } } },
  sar: { short: 'SAR', plots: { value: { kind: 'dots', color: BLUE, width: 1 } } },
  supertrend: { plots: { value: { toneBy: 'direction', width: 2 } }, internal: ['direction'] },
  volatility_stop: { short: 'VStop', plots: { value: { toneBy: 'direction', width: 2 } }, internal: ['direction'] },
  chandelier_exit: { short: 'Chandelier', plots: STOPS },
  chande_kroll_stop: { short: 'CKS', plots: STOPS },
  williams_fractals: { short: 'Fractals', plots: SWINGS(false) },
  pivots_high_low: { short: 'Pivots HL', plots: SWINGS(true) },
  zigzag: { short: 'ZigZag', plots: { pivot: { color: BLUE, width: 2 } }, internal: ['pivot_age', 'swing', 'swing_age'] },
  pivot_points: {
    short: 'Pivots',
    plots: {
      pivot: { color: AMBER, tag: 'P' },
      ...Object.fromEntries([1, 2, 3, 4, 5].flatMap((n) => [[`r${String(n)}`, { color: PALETTE.down, tag: `R${String(n)}` }] as const, [`s${String(n)}`, { color: PALETTE.up, tag: `S${String(n)}` }] as const])),
    },
  },
  ma_ribbon: { short: 'Ribbon' },
  median: { short: 'Median' },
  technical_ratings: {
    short: 'Ratings',
    plots: { value: { kind: 'histogram', tone: 'momentum', color: PALETTE.muted }, averages: { color: BLUE }, oscillators: { color: VIOLET } },
    levels: [{ value: 0.5 }, { value: 0.1, faint: true }, { value: -0.1, faint: true }, { value: -0.5 }],
    zone: [-0.5, 0.5],
  },
  dmi: { short: 'DMI', plots: { plus_di: { color: BLUE }, minus_di: { color: AMBER }, adx: { color: PINK, width: 2 } }, levels: [{ value: 20, faint: true }] },
  bull_bear_power: { short: 'BBP', plots: { value: { kind: 'histogram', tone: 'momentum' } }, ...ZERO },
  kst: { short: 'KST', plots: { value: { color: BLUE }, signal: { color: AMBER } }, ...ZERO },
  stochastic_momentum: { short: 'SMI', plots: { value: { color: BLUE }, signal: { color: AMBER } }, ...bounds(-40, 40, 0) },
  smi_ergodic: { short: 'SMI Ergodic', plots: { value: { color: BLUE }, signal: { color: AMBER }, histogram: { kind: 'histogram', tone: 'momentum' } }, ...ZERO },
  relative_vigor: { short: 'RVGI', plots: { value: { color: TEAL }, signal: { color: PINK } }, ...ZERO },
  relative_volatility: { short: 'RVI', plots: { value: { color: VIOLET } }, ...bounds(20, 80, 50) },
  rank_correlation: { short: 'RCI', plots: { short: { color: BLUE }, mid: { color: AMBER }, long: { color: PINK } }, ...bounds(-80, 80, 0) },
  trend_strength: { short: 'Trend Strength', plots: { value: { color: TEAL } }, ...ZERO },
  woodies_cci: { short: 'Woodies CCI', plots: { cci: { kind: 'histogram', tone: 'momentum' }, turbo: { color: AMBER } }, ...bounds(-100, 100, 0) },
  bbtrend: { short: 'BBTrend', plots: { value: { kind: 'histogram', tone: 'momentum' } }, ...ZERO },
  klinger: { short: 'Klinger', plots: { value: { color: BLUE }, signal: { color: AMBER } }, ...ZERO },
  pvo: { plots: { value: { color: BLUE }, signal: { color: AMBER }, histogram: { kind: 'histogram', tone: 'momentum' } }, ...ZERO },
  nvi: { plots: { value: { color: BLUE }, signal: { color: AMBER } } },
  pvi: { plots: { value: { color: BLUE }, signal: { color: AMBER } } },
  net_volume: { short: 'Net Volume', plots: { value: { kind: 'histogram', tone: 'momentum' } }, ...ZERO },
  volume_profile_visible: { short: 'VPVR' },
  rocr100: { short: 'ROCR 100' },
  relative_volume: { short: 'RVOL', plots: { value: { kind: 'histogram', color: BLUE } }, levels: [{ value: 1 }] },
  ichimoku: {
    short: 'Ichimoku',
    plots: { conversion: { color: BLUE }, base: { color: PINK }, span_a: { color: PALETTE.up }, span_b: { color: PALETTE.down }, lagging: { color: PALETTE.muted } },
    fills: [{ a: 'span_a', b: 'span_b', signed: true }],
  },
  alligator: { short: 'Alligator', plots: { jaw: { color: BLUE }, teeth: { color: PALETTE.down }, lips: { color: PALETTE.up } } },
  macd: { short: 'MACD', plots: { macd: { color: BLUE }, signal: { color: AMBER }, histogram: { kind: 'histogram', tone: 'momentum' } }, ...ZERO },
  awesome_oscillator: { short: 'AO', plots: { value: { kind: 'histogram', tone: 'rising' } }, ...ZERO },
  accelerator_oscillator: { short: 'AC', plots: { value: { kind: 'histogram', tone: 'rising' } }, ...ZERO },
  rsi: { short: 'RSI', plots: { value: { color: VIOLET } }, ...bounds(30, 70, 50) },
  stoch: { short: 'Stoch', plots: { k: { color: BLUE }, d: { color: AMBER } }, ...bounds(20, 80, 50) },
  stochrsi: { short: 'Stoch RSI', plots: { k: { color: BLUE }, d: { color: AMBER } }, ...bounds(20, 80, 50) },
  connors_rsi: { short: 'CRSI', plots: { value: { color: BLUE } }, ...bounds(10, 90, 50) },
  imi: { ...bounds(30, 70, 50) },
  ultosc: { short: 'UO', plots: { value: { color: PINK } }, ...bounds(30, 70, 50) },
  mfi: { short: 'MFI', plots: { value: { color: VIOLET } }, ...bounds(20, 80, 50) },
  willr: { short: '%R', plots: { value: { color: VIOLET } }, ...bounds(-80, -20, -50) },
  cci: { short: 'CCI', plots: { value: { color: BLUE } }, ...bounds(-100, 100, 0) },
  bb_percent_b: { short: 'BB %b', plots: { value: { color: TEAL } }, ...bounds(0, 1, 0.5) },
  bb_bandwidth: { short: 'BBW' },
  choppiness: { short: 'CHOP', ...bounds(38.2, 61.8, 50) },
  aroon: { short: 'Aroon', plots: { up: { color: AMBER }, down: { color: BLUE } } },
  aroonosc: { short: 'Aroon Osc', ...ZERO },
  vortex: { short: 'VI', plots: { plus: { color: BLUE }, minus: { color: PINK } } },
  tsi: { short: 'TSI', plots: { value: { color: BLUE }, signal: { color: PINK } }, ...ZERO },
  fisher: { short: 'Fisher', plots: { value: { color: BLUE }, trigger: { color: AMBER } }, ...ZERO },
  volume_oscillator: { short: 'Volume Osc', ...ZERO },
  historical_volatility: { short: 'HV' },
  linearreg: { short: 'LSMA' },
  linearreg_slope: { short: 'LR slope', ...ZERO },
  linearreg_intercept: { short: 'LR intercept' },
  linearreg_angle: { short: 'LR angle', ...ZERO },
  coppock: { short: 'Coppock', ...ZERO },
  mass_index: { short: 'Mass' },
  ulcer_index: { short: 'Ulcer' },
  mcginley: { short: 'McGinley' },
  highest: { short: 'Highest' },
  lowest: { short: 'Lowest' },
  midpoint: { short: 'Midpoint' },
  midprice: { short: 'Midprice' },
  avgprice: { short: 'OHLC4' },
  medprice: { short: 'HL2' },
  typprice: { short: 'HLC3' },
  wclprice: { short: 'HLCC4' },
  trange: { short: 'TR' },
  stddev: { short: 'StdDev' },
  avgdev: { short: 'AvgDev' },
  var: { short: 'Variance' },
  ad: { short: 'A/D' },
  adosc: { short: 'Chaikin Osc', ...ZERO },
  plus_di: { short: '+DI' },
  minus_di: { short: '−DI' },
  plus_dm: { short: '+DM' },
  minus_dm: { short: '−DM' },
  ...Object.fromEntries(['cmo', 'mom', 'roc', 'rocp', 'bop', 'ppo', 'apo', 'trix', 'cmf', 'efi', 'eom', 'dpo'].map((id) => [id, ZERO])),
};

/** The marks candlestick patterns leave on the bars. */
export const PATTERN_MARKS: Record<string, string> = {
  cdl_engulfing: 'E',
  cdl_hammer: 'H',
  cdl_hanging_man: 'HM',
  cdl_inverted_hammer: 'IH',
  cdl_shooting_star: 'SS',
  cdl_doji: 'D',
  cdl_morning_star: 'MS',
  cdl_evening_star: 'ES',
  cdl_harami: 'Ha',
  cdl_piercing: 'P',
  cdl_dark_cloud_cover: 'DC',
};

/** Drawn on the price pane: overlays, and candlestick patterns (as marks on their bars). */
export const drawsOnPrice = (spec: Pick<IndicatorSpec, 'overlay' | 'category'>): boolean => spec.overlay || spec.category === 'pattern';

/** The short name of an indicator: from its look, else its id when that is an acronym, else its name. */
export function shortName(spec: Pick<IndicatorSpec, 'id' | 'name' | 'category'>): string {
  const known = LOOKS[spec.id]?.short;
  if (known !== undefined) return known;
  if (spec.category === 'pattern') return spec.name;
  return spec.id.length <= 5 && !spec.id.includes('_') ? spec.id.toUpperCase() : spec.name;
}

/**
 * The look of `spec` before the user's changes. `tint` picks where in the hand-out colours a single
 * line starts, so three moving averages on one chart are three colours.
 */
export function defaultLook(spec: IndicatorSpec, tint = 0): IndicatorLook {
  const entry = LOOKS[spec.id] ?? {};
  const plots: Record<string, PlotLook> = {};
  // A lone line on the price takes the next free colour; an oscillator keeps the one it is known by.
  const own = spec.overlay && spec.outputs.length === 1;
  spec.outputs.forEach((output, i) => {
    if (entry.internal?.includes(output) === true) return;
    const change = entry.plots?.[output] ?? {};
    const color = SERIES_COLORS[(i + tint) % SERIES_COLORS.length] ?? AMBER;
    plots[output] = { kind: 'line', color, width: 1, dash: 'solid', hidden: false, ...change, ...(own && change.kind === undefined ? { color } : {}) };
  });
  return { short: shortName(spec), plots, levels: entry.levels ?? [], zone: entry.zone ?? null, fills: entry.fills ?? [] };
}
