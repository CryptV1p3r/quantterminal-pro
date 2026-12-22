/**
 * What a script's run puts on a chart, ready to paint: its plots with their settings read and the
 * user's changes over them, its drawings, and the range of prices it needs on screen. A scene
 * counts bars from the first one the script ran on, which need not be the first on the chart.
 */

import type { IndicatorSeries, ScriptDrawings, ScriptInfo, ScriptPlot, ScriptRun, ScriptValue } from '@quantterminal/quant-wasm';

import type { OutputStyle } from '../indicators/instance.ts';
import type { Dash, LineWidth, PlotKind, PlotLook } from '../indicators/looks.ts';

/** `0xRRGGBBAA`, one for all bars or one for each; 0 is none. */
export type Paint = number | Uint32Array;
export const paintAt = (paint: Paint | undefined, i: number): number => (paint === undefined ? 0 : typeof paint === 'number' ? paint : (paint[i] ?? 0));

export type LineStyleName = 'line' | 'linebr' | 'stepline' | 'stepline_diamond' | 'steplinebr' | 'histogram' | 'columns' | 'area' | 'areabr' | 'circles' | 'cross';
export type SizeName = 'auto' | 'tiny' | 'small' | 'normal' | 'large' | 'huge';

interface Base {
  /** Unique in the script: its title, numbered when two share one. */
  name: string;
  hidden: boolean;
  /** Bars it is moved to the right. */
  offset: number;
  /** Only this many of the newest bars show it. */
  last: number;
  /** On the price although the script has a pane of its own. */
  forced: boolean;
}
export interface LinePlot extends Base {
  kind: 'line';
  values: Float64Array;
  color: Paint;
  style: LineStyleName;
  width: number;
  dash: Dash;
  base: number;
  /** A level at the newest value, across the chart. */
  track: boolean;
  join: boolean;
}
export interface ShapePlot extends Base {
  kind: 'shape';
  values: Float64Array;
  color: Paint;
  textColor: Paint;
  /** A shape of the language, or a character. */
  shape: string;
  char: string | null;
  location: 'abovebar' | 'belowbar' | 'top' | 'bottom' | 'absolute';
  text: string;
  size: SizeName;
}
export interface ArrowPlot extends Base {
  kind: 'arrow';
  values: Float64Array;
  up: Paint;
  down: Paint;
  shortest: number;
  longest: number;
}
export interface CandlePlot extends Base {
  kind: 'candle' | 'bar';
  /** Open, high, low, close. */
  prices: Float64Array[];
  color: Paint;
  wick: Paint;
  border: Paint;
}
export interface LevelPlot extends Base {
  kind: 'level';
  price: number;
  color: number;
  width: number;
  dash: Dash;
}
export interface FillPlot extends Base {
  kind: 'fill';
  /** Places of the two edges in {@link ScriptScene.plots}. */
  a: number;
  b: number;
  color: Paint;
  /** A gradient: the prices and colours of its ends. */
  gradient: { top: Float64Array; bottom: Float64Array; from: Paint; to: Paint } | null;
  gaps: boolean;
}
export interface TintPlot extends Base {
  kind: 'background' | 'bar_color';
  color: Paint;
}
export type PlotView = LinePlot | ShapePlot | ArrowPlot | CandlePlot | LevelPlot | FillPlot | TintPlot;

/** Kinds of drawings that can be hidden as a whole, by the name their switch is stored under. */
export const DRAWING_SWITCHES = { lines: '$lines', labels: '$labels', boxes: '$boxes', tables: '$tables' } as const;
export type DrawingSwitch = keyof typeof DRAWING_SWITCHES;

export interface ScriptScene {
  /** Open time of the first bar it ran on, and how many there were. */
  from: number;
  bars: number;
  overlay: boolean;
  /** Whether what is on the price lies behind the candles. */
  behind: boolean;
  plots: readonly PlotView[];
  drawings: ScriptDrawings;
}

const DISPLAY_PANE = 1;
const DISPLAY_LEGEND = 2 | 8;

const LINE_STYLES: ReadonlySet<string> = new Set(['line', 'linebr', 'stepline', 'stepline_diamond', 'steplinebr', 'histogram', 'columns', 'area', 'areabr', 'circles', 'cross']);

const number = (value: ScriptValue | undefined, otherwise: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : otherwise);
const text = (value: ScriptValue | undefined, otherwise: string): string => (typeof value === 'string' ? value : otherwise);
const dashOf = (value: ScriptValue | undefined): Dash => (value === 'dashed' || value === 'dotted' ? value : 'solid');
const sizeOf = (value: ScriptValue | undefined): SizeName => (value === 'tiny' || value === 'small' || value === 'normal' || value === 'large' || value === 'huge' ? value : 'auto');
/** The settings of `hline` hold its colour as `#RRGGBBAA`. */
const hex = (value: ScriptValue | undefined): number => (typeof value === 'string' && /^#[0-9a-f]{8}$/i.test(value) ? Number.parseInt(value.slice(1), 16) : 0);

/** `rgb` (`#rrggbb`) in place of the hue of `paint`, whose bars without a colour stay without one. */
export function recolor(paint: Paint, rgb: string): Paint {
  const hue = Number.parseInt(rgb.slice(1), 16) * 256;
  if (typeof paint === 'number') return paint === 0 ? hue + 255 : hue + (paint & 255);
  return paint.map((c) => (c === 0 ? 0 : hue + (c & 255)));
}

/** `#rrggbb` of the newest colour a plot has, for its label and legend. */
export function newestColor(paint: Paint, otherwise: string): string {
  let color = 0;
  if (typeof paint === 'number') color = paint;
  else for (let i = paint.length - 1; i >= 0 && color === 0; i -= 1) color = paint[i] ?? 0;
  return color === 0 ? otherwise : `#${(color >>> 8).toString(16).padStart(6, '0')}`;
}

const cssColors = new Map<number, string>();
/** `0xRRGGBBAA` as a canvas takes it. */
export function css(color: number): string {
  let known = cssColors.get(color);
  if (known === undefined) {
    known = `#${(color >>> 0).toString(16).padStart(8, '0')}`;
    // Gradients make many colours; the map starts again before it grows large.
    if (cssColors.size > 4096) cssColors.clear();
    cssColors.set(color, known);
  }
  return known;
}

const STYLE_OF_KIND: Record<PlotKind, LineStyleName> = { line: 'line', step: 'stepline', histogram: 'columns', area: 'area', dots: 'circles' };
const KIND_OF_STYLE: Record<LineStyleName, PlotKind> = {
  line: 'line',
  linebr: 'line',
  stepline: 'step',
  stepline_diamond: 'step',
  steplinebr: 'step',
  histogram: 'histogram',
  columns: 'histogram',
  area: 'area',
  areabr: 'area',
  circles: 'dots',
  cross: 'dots',
};

const WORDS: Record<ScriptPlot['kind'], string> = {
  line: 'Plot',
  shape: 'Shapes',
  char: 'Characters',
  arrow: 'Arrows',
  candle: 'Candles',
  bar: 'Bars',
  hline: 'Level',
  fill: 'Fill',
  background: 'Background',
  bar_color: 'Bar color',
};

/** A name for every plot: its title, or what it is, numbered when it is not the only one. */
export function plotNames(plots: readonly Pick<ScriptPlot, 'kind' | 'title'>[]): string[] {
  const wanted = plots.map((p) => p.title.trim().slice(0, 64) || WORDS[p.kind]);
  const seen = new Map<string, number>();
  return wanted.map((name) => {
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name} ${n}`;
  });
}

function view(plot: ScriptPlot, name: string, style: OutputStyle | undefined): PlotView {
  const { settings, numbers } = plot;
  const display = number(settings.display, 31);
  const base: Base = {
    name,
    hidden: style?.hidden ?? (display & DISPLAY_PANE) === 0,
    offset: Math.trunc(number(settings.offset, 0)),
    last: Math.max(0, number(settings.show_last, Number.POSITIVE_INFINITY)),
    forced: settings.force_overlay === true,
  };
  const paint = (at: number): Paint => {
    const own = plot.colors[at] ?? 0;
    return at === 0 && style?.color !== undefined ? recolor(own, style.color) : own;
  };
  const values = numbers[0] ?? new Float64Array();
  switch (plot.kind) {
    case 'line': {
      const own = text(settings.style, 'line');
      return {
        ...base,
        kind: 'line',
        values,
        color: paint(0),
        style: style?.kind !== undefined ? STYLE_OF_KIND[style.kind] : LINE_STYLES.has(own) ? (own as LineStyleName) : 'line',
        width: style?.width ?? Math.min(Math.max(number(settings.linewidth, 1), 1), 40),
        dash: style?.dash ?? dashOf(settings.linestyle),
        base: number(settings.histbase, 0),
        track: settings.trackprice === true,
        join: settings.join === true,
      };
    }
    case 'shape':
    case 'char': {
      const location = text(settings.location, 'abovebar');
      return {
        ...base,
        kind: 'shape',
        values,
        color: paint(0),
        textColor: plot.colors[1] ?? 0,
        shape: text(settings.style, 'xcross'),
        char: plot.kind === 'char' ? text(settings.char, '★') : null,
        location: location === 'belowbar' || location === 'top' || location === 'bottom' || location === 'absolute' ? location : 'abovebar',
        text: text(settings.text, ''),
        size: sizeOf(settings.size),
      };
    }
    case 'arrow':
      return { ...base, kind: 'arrow', values, up: paint(0), down: plot.colors[1] ?? 0, shortest: number(settings.minheight, 5), longest: number(settings.maxheight, 100) };
    case 'candle':
      return { ...base, kind: 'candle', prices: numbers, color: paint(0), wick: plot.colors[1] ?? 0, border: plot.colors[2] ?? 0 };
    case 'bar':
      return { ...base, kind: 'bar', prices: numbers, color: paint(0), wick: 0, border: 0 };
    case 'hline': {
      const color = hex(settings.color);
      return {
        ...base,
        kind: 'level',
        price: number(settings.price, Number.NaN),
        color: style?.color === undefined ? color : (recolor(color, style.color) as number),
        width: style?.width ?? number(settings.linewidth, 1),
        dash: style?.dash ?? dashOf(settings.linestyle),
      };
    }
    case 'fill': {
      const [top, bottom] = numbers;
      return {
        ...base,
        kind: 'fill',
        a: number(settings.plot1, -1),
        b: number(settings.plot2, -1),
        color: paint(0),
        gradient: top === undefined || bottom === undefined ? null : { top, bottom, from: paint(0), to: plot.colors[1] ?? 0 },
        gaps: settings.fillgaps === true,
      };
    }
    case 'background':
    case 'bar_color':
      return { ...base, kind: plot.kind, color: paint(0) };
  }
}

const NONE: ScriptDrawings = { lines: [], labels: [], boxes: [], linefills: [], polylines: [], tables: [] };

/** The scene of `run`, whose first bar opened at `from`. */
export function scriptScene(run: ScriptRun, from: number, info: Pick<ScriptInfo, 'overlay' | 'behind_chart'>, styles: Record<string, OutputStyle>): ScriptScene {
  const names = plotNames(run.plots);
  const shows = (part: DrawingSwitch) => styles[DRAWING_SWITCHES[part]]?.hidden !== true;
  const { drawings } = run;
  return {
    from,
    bars: run.bars,
    overlay: info.overlay,
    behind: info.overlay && info.behind_chart,
    plots: run.plots.map((plot, i) => view(plot, names[i] ?? '', styles[names[i] ?? ''])),
    drawings: {
      ...NONE,
      ...(shows('lines') ? { lines: drawings.lines, linefills: drawings.linefills, polylines: drawings.polylines } : {}),
      ...(shows('labels') ? { labels: drawings.labels } : {}),
      ...(shows('boxes') ? { boxes: drawings.boxes } : {}),
      ...(shows('tables') ? { tables: drawings.tables } : {}),
    },
  };
}

/** The values the legend and the data window show, as series of the chart's indicators. */
export function legendSeries(run: ScriptRun): IndicatorSeries[] {
  const names = plotNames(run.plots);
  return run.plots.flatMap((plot, i) => {
    const values = plot.numbers[0];
    if (values === undefined || (plot.kind !== 'line' && plot.kind !== 'arrow')) return [];
    if ((number(plot.settings.display, 31) & DISPLAY_LEGEND) === 0) return [];
    return [{ name: names[i] ?? '', offset: Math.trunc(number(plot.settings.offset, 0)), values }];
  });
}

const THIN: LineWidth = 1;
/** The settings a plot starts from in the Style tab. */
export function plotLooks(run: ScriptRun, styles: Record<string, OutputStyle>, colors: readonly string[]): Record<string, PlotLook> {
  const names = plotNames(run.plots);
  return Object.fromEntries(
    run.plots.map((plot, i) => {
      const name = names[i] ?? '';
      const v = view(plot, name, styles[name]);
      const own = colors[i % colors.length] ?? '#ffffff';
      const paint = v.kind === 'arrow' ? v.up : v.kind === 'level' ? v.color : v.color;
      const look: PlotLook = {
        kind: v.kind === 'line' ? KIND_OF_STYLE[v.style] : 'line',
        color: newestColor(paint, own),
        width: v.kind === 'line' || v.kind === 'level' ? (Math.min(Math.max(Math.round(v.width), 1), 4) as LineWidth) : THIN,
        dash: v.kind === 'line' || v.kind === 'level' ? v.dash : 'solid',
        hidden: v.hidden,
      };
      return [name, look];
    }),
  );
}

/** Whether a plot belongs on the price (`true`) or in the script's own pane. */
export const onPrice = (scene: Pick<ScriptScene, 'overlay'>, item: { forced?: boolean; force_overlay?: boolean; kind?: string }): boolean =>
  scene.overlay || item.forced === true || item.force_overlay === true || item.kind === 'bar_color';

/** Lowest and highest price between two bars (of the scene) of what belongs on one pane; `null` when it has none. */
export function priceRange(scene: ScriptScene, price: boolean, first: number, last: number): [number, number] | null {
  let [low, high] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const take = (value: number | undefined) => {
    if (value === undefined || !Number.isFinite(value)) return;
    if (value < low) low = value;
    if (value > high) high = value;
  };
  const over = (plot: Base, values: Float64Array, visit: (value: number, i: number) => void) => {
    const start = Math.max(0, Math.floor(first) - plot.offset, plot.last === Number.POSITIVE_INFINITY ? 0 : scene.bars - plot.last);
    const end = Math.min(values.length - 1, Math.ceil(last) - plot.offset);
    for (let i = start; i <= end; i += 1) visit(values[i] ?? Number.NaN, i);
  };
  for (const plot of scene.plots) {
    if (plot.hidden || onPrice(scene, plot) !== price) continue;
    switch (plot.kind) {
      case 'line':
        over(plot, plot.values, (value, i) => paintAt(plot.color, i) !== 0 && take(value));
        // Columns and areas stand on their base.
        if (plot.style === 'histogram' || plot.style === 'columns' || plot.style === 'area' || plot.style === 'areabr') if (!price) take(plot.base);
        break;
      case 'shape':
        if (plot.location === 'absolute') over(plot, plot.values, take);
        break;
      case 'candle':
      case 'bar':
        for (const values of plot.prices) over(plot, values, take);
        break;
      case 'level':
        if (!price) take(plot.price);
        break;
    }
  }
  if (!price && low > high) {
    // A pane with drawings only shows them all.
    for (const line of scene.drawings.lines) for (const y of [line.y1, line.y2]) take(y ?? Number.NaN);
    for (const box of scene.drawings.boxes) for (const y of [box.top, box.bottom]) take(y ?? Number.NaN);
    for (const label of scene.drawings.labels) take(label.y ?? Number.NaN);
  }
  return low > high ? null : [low, high];
}
