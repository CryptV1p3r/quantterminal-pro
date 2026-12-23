/**
 * Chart settings: the colours and labels every chart of the workspace shares. Stored with the
 * workspace and with named layouts; anything missing or malformed falls back to the default.
 */

import { isLight, LIGHT, PALETTE } from '../ui/palette.ts';
import type { LineDash, LineWidth } from '../ui/style.tsx';
import { DATE_FORMATS, DEFAULT_DATE_STYLE, type DateFormat, type DateStyle } from './dateStyle.ts';

export const GRID_LINES = ['both', 'vertical', 'horizontal', 'none'] as const;
export type GridLines = (typeof GRID_LINES)[number];

/** What a bar's close is compared with to tell whether it rose: its own open, or the close before. */
export const COLOR_BASES = ['open', 'previous'] as const;
export type ColorBase = (typeof COLOR_BASES)[number];

/** How the tags of positions and orders say what they are worth. */
export const PROFIT_TEXTS = ['money', 'percent', 'both', 'none'] as const;
export type ProfitText = (typeof PROFIT_TEXTS)[number];

export const DASHES: readonly LineDash[] = ['solid', 'dashed', 'dotted'];
export const SCALE_SIZES = { least: 9, most: 20 } as const;

export interface ChartSettings extends DateStyle {
  upColor: string;
  downColor: string;
  /** Candles show their bodies, their wicks and their borders. */
  bodies: boolean;
  wicks: boolean;
  borders: boolean;
  /** Colours of borders and wicks; `null` takes them from the body. */
  borderUpColor: string | null;
  borderDownColor: string | null;
  wickUpColor: string | null;
  wickDownColor: string | null;
  colorBy: ColorBase;
  volume: boolean;
  /** Decimals of prices, or `null` for as many as the series carries. */
  decimals: number | null;
  /** The line at the newest price. */
  priceLine: boolean;
  /** Time left in the forming bar, under the newest price on the scale. */
  countdown: boolean;
  /** Lines at the highest and lowest price on screen. */
  highLow: boolean;
  /** The + on the price scale beside the crosshair. */
  plusButton: boolean;
  /** Newest values of indicators on the scale of their own pane. */
  indicatorLabels: boolean;
  /** Beside the newest price on the scale: the market's name, and its change over the day. */
  nameLabel: boolean;
  percentLabel: boolean;
  /** Lines at the best bid and ask of a streaming market. */
  bidAsk: boolean;
  bidColor: string;
  askColor: string;
  legendTitle: boolean;
  legendValues: boolean;
  legendChange: boolean;
  legendVolume: boolean;
  indicatorInputs: boolean;
  indicatorValues: boolean;
  background: string;
  /** The colour the background fades to at the bottom; `null` keeps it plain. */
  backgroundTo: string | null;
  grid: GridLines;
  gridColor: string;
  gridOpacity: number;
  gridDash: LineDash;
  crosshairColor: string;
  crosshairWidth: LineWidth;
  crosshairDash: LineDash;
  /** Colour and size of the text on both scales. */
  scaleColor: string;
  scaleSize: number;
  /** A line where one day ends and the next begins, in the chart's time zone. */
  dayBreaks: boolean;
  dayBreakColor: string;
  dayBreakDash: LineDash;
  watermark: boolean;
  /** Empty space above and below the prices, percent of the pane. */
  marginTop: number;
  marginBottom: number;
  /** Empty bars after the newest one. */
  marginRight: number;
  /** Waiting orders with their exits, and open positions with theirs. */
  orders: boolean;
  positions: boolean;
  /** Arrows where orders filled, and the quantity and price beside them. */
  fills: boolean;
  fillLabels: boolean;
  /** The button on a position that turns it around. */
  reverseButton: boolean;
  positionProfit: ProfitText;
  exitProfit: ProfitText;
  /** Lines of price alerts. */
  alertLines: boolean;
}

/** What belongs to the person's trading and not to a look: a template never hides an open order. */
export const TRADING_KEYS = ['orders', 'positions', 'fills', 'fillLabels', 'reverseButton', 'positionProfit', 'exitProfit', 'alertLines'] as const satisfies readonly (keyof ChartSettings)[];
export type ChartLook = Omit<ChartSettings, (typeof TRADING_KEYS)[number]>;

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  ...DEFAULT_DATE_STYLE,
  upColor: PALETTE.up,
  downColor: PALETTE.down,
  bodies: true,
  wicks: true,
  borders: false,
  borderUpColor: null,
  borderDownColor: null,
  wickUpColor: null,
  wickDownColor: null,
  colorBy: 'open',
  volume: true,
  decimals: null,
  priceLine: true,
  countdown: true,
  highLow: false,
  plusButton: true,
  indicatorLabels: true,
  nameLabel: false,
  percentLabel: false,
  bidAsk: false,
  bidColor: PALETTE.up,
  askColor: PALETTE.down,
  legendTitle: true,
  legendValues: true,
  legendChange: true,
  legendVolume: true,
  indicatorInputs: true,
  indicatorValues: true,
  background: PALETTE.panel,
  backgroundTo: null,
  grid: 'both',
  gridColor: PALETTE.grid,
  gridOpacity: 1,
  gridDash: 'solid',
  crosshairColor: PALETTE.faint,
  crosshairWidth: 1,
  crosshairDash: 'dashed',
  scaleColor: PALETTE.muted,
  scaleSize: 12,
  dayBreaks: false,
  dayBreakColor: PALETTE.faint,
  dayBreakDash: 'dashed',
  watermark: false,
  marginTop: 14,
  marginBottom: 8,
  marginRight: 8,
  orders: true,
  positions: true,
  fills: true,
  fillLabels: true,
  reverseButton: true,
  positionProfit: 'money',
  exitProfit: 'money',
  alertLines: true,
};

const COLOR = /^#[0-9a-f]{6}$/i;

type KeyOf<T> = { [K in keyof ChartSettings]: ChartSettings[K] extends T ? (T extends ChartSettings[K] ? K : never) : never }[keyof ChartSettings];

/** Stored settings with every value checked; unknown keys are dropped. */
export function readChartSettings(value: unknown): ChartSettings {
  const v = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const d = DEFAULT_CHART_SETTINGS;
  const isColor = (x: unknown): x is string => typeof x === 'string' && COLOR.test(x);
  const color = (key: KeyOf<string>): string => (isColor(v[key]) ? v[key] : d[key]);
  const colorOrNone = (key: KeyOf<string | null>): string | null => (isColor(v[key]) || v[key] === null ? v[key] : d[key]);
  const flag = (key: KeyOf<boolean>): boolean => (typeof v[key] === 'boolean' ? v[key] : d[key]);
  const within = (key: 'marginTop' | 'marginBottom' | 'marginRight' | 'gridOpacity' | 'scaleSize', min: number, max: number) => (typeof v[key] === 'number' && v[key] >= min && v[key] <= max ? v[key] : d[key]);
  const one = <T>(options: readonly T[], x: unknown, otherwise: T): T => (options.includes(x as T) ? (x as T) : otherwise);
  return {
    upColor: color('upColor'),
    downColor: color('downColor'),
    bodies: flag('bodies'),
    wicks: flag('wicks'),
    borders: flag('borders'),
    borderUpColor: colorOrNone('borderUpColor'),
    borderDownColor: colorOrNone('borderDownColor'),
    wickUpColor: colorOrNone('wickUpColor'),
    wickDownColor: colorOrNone('wickDownColor'),
    colorBy: one(COLOR_BASES, v.colorBy, d.colorBy),
    volume: flag('volume'),
    decimals: typeof v.decimals === 'number' && Number.isInteger(v.decimals) && v.decimals >= 0 && v.decimals <= 8 ? v.decimals : null,
    priceLine: flag('priceLine'),
    countdown: flag('countdown'),
    highLow: flag('highLow'),
    plusButton: flag('plusButton'),
    indicatorLabels: flag('indicatorLabels'),
    nameLabel: flag('nameLabel'),
    percentLabel: flag('percentLabel'),
    bidAsk: flag('bidAsk'),
    bidColor: color('bidColor'),
    askColor: color('askColor'),
    legendTitle: flag('legendTitle'),
    legendValues: flag('legendValues'),
    legendChange: flag('legendChange'),
    legendVolume: flag('legendVolume'),
    indicatorInputs: flag('indicatorInputs'),
    indicatorValues: flag('indicatorValues'),
    background: color('background'),
    backgroundTo: colorOrNone('backgroundTo'),
    grid: one(GRID_LINES, v.grid, d.grid),
    gridColor: color('gridColor'),
    gridOpacity: within('gridOpacity', 0, 1),
    gridDash: one(DASHES, v.gridDash, d.gridDash),
    crosshairColor: color('crosshairColor'),
    crosshairWidth: one<LineWidth>([1, 2, 3, 4], v.crosshairWidth, d.crosshairWidth),
    crosshairDash: one(DASHES, v.crosshairDash, d.crosshairDash),
    scaleColor: color('scaleColor'),
    scaleSize: Math.round(within('scaleSize', SCALE_SIZES.least, SCALE_SIZES.most)),
    dayBreaks: flag('dayBreaks'),
    dayBreakColor: color('dayBreakColor'),
    dayBreakDash: one(DASHES, v.dayBreakDash, d.dayBreakDash),
    dateFormat: one<DateFormat>(DATE_FORMATS, v.dateFormat, d.dateFormat),
    weekday: flag('weekday'),
    hours12: flag('hours12'),
    watermark: flag('watermark'),
    marginTop: within('marginTop', 0, 40),
    marginBottom: within('marginBottom', 0, 40),
    marginRight: within('marginRight', 0, 100),
    orders: flag('orders'),
    positions: flag('positions'),
    fills: flag('fills'),
    fillLabels: flag('fillLabels'),
    reverseButton: flag('reverseButton'),
    positionProfit: one(PROFIT_TEXTS, v.positionProfit, d.positionProfit),
    exitProfit: one(PROFIT_TEXTS, v.exitProfit, d.exitProfit),
    alertLines: flag('alertLines'),
  };
}

type Inks = Pick<ChartSettings, 'gridColor' | 'crosshairColor' | 'scaleColor' | 'dayBreakColor'>;

/** The colours of lines and texts on the chart. On a light background those nobody has changed turn dark, or they could not be read. */
export function inksOf(settings: ChartSettings): Inks {
  const own = (key: keyof Inks, dark: string): string => (isLight(settings.background) && settings[key] === DEFAULT_CHART_SETTINGS[key] ? dark : settings[key]);
  return { gridColor: own('gridColor', LIGHT.raised), crosshairColor: own('crosshairColor', LIGHT.faint), scaleColor: own('scaleColor', LIGHT.muted), dayBreakColor: own('dayBreakColor', LIGHT.faint) };
}

/** The settings without what belongs to trading. */
export function lookOf(settings: ChartSettings): ChartLook {
  const look: Partial<ChartSettings> = { ...settings };
  for (const key of TRADING_KEYS) delete look[key];
  return look as ChartLook;
}

/** `settings` in another look; orders, positions and alerts stay shown or hidden as they are. */
export const withLook = (settings: ChartSettings, look: ChartLook): ChartSettings => ({ ...settings, ...look });

export const DEFAULT_LOOK: ChartLook = lookOf(DEFAULT_CHART_SETTINGS);
