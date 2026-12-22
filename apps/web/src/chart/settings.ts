/**
 * Chart settings: the colours and labels every chart of the workspace shares. Stored with the
 * workspace and with named layouts; anything missing or malformed falls back to the default.
 */

import { PALETTE } from '../ui/palette.ts';

export const GRID_LINES = ['both', 'vertical', 'horizontal', 'none'] as const;
export type GridLines = (typeof GRID_LINES)[number];

export interface ChartSettings {
  upColor: string;
  downColor: string;
  /** Candles show their wicks, and their borders. */
  wicks: boolean;
  borders: boolean;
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
  legendTitle: boolean;
  legendValues: boolean;
  legendChange: boolean;
  legendVolume: boolean;
  indicatorInputs: boolean;
  indicatorValues: boolean;
  background: string;
  grid: GridLines;
  watermark: boolean;
  /** Empty space above and below the prices, percent of the pane. */
  marginTop: number;
  marginBottom: number;
  /** Empty bars after the newest one. */
  marginRight: number;
}

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  upColor: PALETTE.up,
  downColor: PALETTE.down,
  wicks: true,
  borders: false,
  volume: true,
  decimals: null,
  priceLine: true,
  countdown: true,
  highLow: false,
  plusButton: true,
  indicatorLabels: true,
  legendTitle: true,
  legendValues: true,
  legendChange: true,
  legendVolume: true,
  indicatorInputs: true,
  indicatorValues: true,
  background: PALETTE.panel,
  grid: 'both',
  watermark: false,
  marginTop: 14,
  marginBottom: 8,
  marginRight: 8,
};

const COLOR = /^#[0-9a-f]{6}$/i;

/** Stored settings with every value checked; unknown keys are dropped. */
export function readChartSettings(value: unknown): ChartSettings {
  const v = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const d = DEFAULT_CHART_SETTINGS;
  const color = (key: 'upColor' | 'downColor' | 'background') => (typeof v[key] === 'string' && COLOR.test(v[key]) ? v[key] : d[key]);
  const flag = <K extends keyof ChartSettings>(key: K): boolean => (typeof v[key] === 'boolean' ? (v[key] as boolean) : (d[key] as boolean));
  const within = (key: 'marginTop' | 'marginBottom' | 'marginRight', max: number) => (typeof v[key] === 'number' && v[key] >= 0 && v[key] <= max ? v[key] : d[key]);
  return {
    upColor: color('upColor'),
    downColor: color('downColor'),
    wicks: flag('wicks'),
    borders: flag('borders'),
    volume: flag('volume'),
    decimals: typeof v.decimals === 'number' && Number.isInteger(v.decimals) && v.decimals >= 0 && v.decimals <= 8 ? v.decimals : null,
    priceLine: flag('priceLine'),
    countdown: flag('countdown'),
    highLow: flag('highLow'),
    plusButton: flag('plusButton'),
    indicatorLabels: flag('indicatorLabels'),
    legendTitle: flag('legendTitle'),
    legendValues: flag('legendValues'),
    legendChange: flag('legendChange'),
    legendVolume: flag('legendVolume'),
    indicatorInputs: flag('indicatorInputs'),
    indicatorValues: flag('indicatorValues'),
    background: color('background'),
    grid: GRID_LINES.includes(v.grid as GridLines) ? (v.grid as GridLines) : d.grid,
    watermark: flag('watermark'),
    marginTop: within('marginTop', 40),
    marginBottom: within('marginBottom', 40),
    marginRight: within('marginRight', 100),
  };
}
