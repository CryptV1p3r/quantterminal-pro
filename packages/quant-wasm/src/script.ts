/**
 * Indicators written as text (the Pine language, versions 4 to 6), typed for TypeScript. Shared
 * by the WebAssembly build (`@quantterminal/quant-wasm`) and the Node addon
 * (`@quantterminal/quant-node`): both pass their raw exports to {@link scriptApi}. The language
 * and its rules are documented in `crates/quant-core/src/script/mod.rs`.
 *
 * Colours are `#RRGGBBAA` in JSON and `0xRRGGBBAA` in arrays. Places in a script are counted in
 * Unicode code points, not in UTF-16 units.
 */

/** Something to tell the author about a place in the script. */
export interface ScriptDiagnostic {
  severity: 'error' | 'warning';
  message: string;
  /** Code points `start..end`. */
  start: number;
  end: number;
  /** Counted from 1. */
  line: number;
  column: number;
}

export type ScriptInputKind =
  | 'int'
  | 'float'
  | 'bool'
  | 'string'
  | 'text_area'
  | 'color'
  | 'source'
  | 'timeframe'
  | 'session'
  | 'symbol'
  | 'price'
  | 'time'
  | 'enum';

export type ScriptValue = number | string | boolean | null;

/** A setting a script asks for. */
export interface ScriptInput {
  /** Its name in the script, the key of {@link ScriptOptions.inputs}. */
  id: string;
  kind: ScriptInputKind;
  title: string;
  default: ScriptValue;
  min?: number;
  max?: number;
  step?: number;
  options?: { value: ScriptValue; label: string }[];
  /** The heading it stands under. */
  group?: string;
  /** Inputs with the same word share a line. */
  inline?: string;
  tooltip?: string;
}

/** What a script declares. */
export interface ScriptInfo {
  /** Whether it can run: no diagnostic is an error. */
  ok: boolean;
  /** Language version it is read as. */
  version: number;
  title: string;
  short_title: string;
  /** Drawn over the price instead of in a pane of its own. */
  overlay: boolean;
  /** Drawn behind the bars it lies over, as scripts are unless they ask for the front. */
  behind_chart: boolean;
  inputs: ScriptInput[];
  /** Titles of its plots, in order. */
  plots: string[];
  /** Conditions an alert can watch. */
  alerts: string[];
  /** Time zones it names. */
  zones: string[];
  diagnostics: ScriptDiagnostic[];
}

/** The language as data, for an editor. */
export interface ScriptReference {
  keywords: string[];
  types: string[];
  functions: { name: string; doc: string; overloads: { params: string; returns: string }[] }[];
  variables: { name: string; type: string; doc: string }[];
  constants: { name: string; type: string; value: string | number }[];
}

/** The bars a script runs on, oldest first. */
export interface ScriptBars {
  tsOpenMs: ArrayLike<number>;
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  volume: ArrayLike<number>;
}

export interface ScriptOptions {
  symbol?: string;
  venue?: string;
  asset_class?: string;
  /** `5m`, `1h`, `1d`; found out from the bars when absent. */
  timeframe?: string;
  /** Smallest price step; found out from the prices when absent. */
  mintick?: number;
  /** Time zone of the market, UTC unless given. */
  timezone?: string;
  /** Settings that differ from the script's defaults, by {@link ScriptInput.id}. */
  inputs?: Record<string, ScriptValue>;
  /** The clock (epoch ms) while the last bar may still be trading. */
  now?: number;
  /** The chart's colours, `0xRRGGBBAA`. */
  foreground?: number;
  background?: number;
  /** Steps the run may take before it is stopped. */
  fuel?: number;
  /** Steps it may take on one bar. */
  bar_fuel?: number;
}

/**
 * What a plot draws. `line`: a value, a colour. `shape`, `char`: a condition or price; colours
 * of the shape and its text. `arrow`: a value; colours up and down. `candle`: four prices;
 * colours of body, wick and border. `bar`: four prices, a colour. `hline`: its settings only.
 * `fill`: a colour, or two values and two colours of a gradient. `background`, `bar_color`: a
 * colour.
 */
export type ScriptPlotKind = 'line' | 'shape' | 'char' | 'arrow' | 'candle' | 'bar' | 'hline' | 'fill' | 'background' | 'bar_color';

export interface ScriptPlot {
  kind: ScriptPlotKind;
  title: string;
  /** Its other arguments, by the names of the language; those without a value are absent. */
  settings: Record<string, ScriptValue>;
  /** A value for every bar, `NaN` where there is none. */
  numbers: Float64Array[];
  /** One colour, or one for every bar; 0 is none. */
  colors: (number | Uint32Array)[];
}

type Place = 'bar_index' | 'bar_time';
type Extend = 'none' | 'left' | 'right' | 'both';
type TextSize = 'auto' | 'tiny' | 'small' | 'normal' | 'large' | 'huge' | number;

export interface ScriptLine {
  x1: number | null;
  y1: number | null;
  x2: number | null;
  y2: number | null;
  xloc: Place;
  extend: Extend;
  color: string | null;
  style: 'solid' | 'dashed' | 'dotted' | 'arrow_left' | 'arrow_right' | 'arrow_both';
  width: number;
  /** On the price, also when the script has a pane of its own. */
  force_overlay: boolean;
}

export interface ScriptLabel {
  x: number | null;
  y: number | null;
  text: string | null;
  xloc: Place;
  yloc: 'price' | 'abovebar' | 'belowbar';
  color: string | null;
  style: string;
  textcolor: string | null;
  size: TextSize;
  textalign: 'left' | 'center' | 'right';
  tooltip: string | null;
  text_font_family: string;
  /** Bits: 1 bold, 2 italic. */
  text_formatting: number;
  force_overlay: boolean;
}

export interface ScriptBox {
  left: number | null;
  top: number | null;
  right: number | null;
  bottom: number | null;
  border_color: string | null;
  border_width: number;
  border_style: 'solid' | 'dashed' | 'dotted';
  extend: Extend;
  xloc: Place;
  bgcolor: string | null;
  text: string | null;
  text_size: TextSize;
  text_color: string | null;
  text_halign: 'left' | 'center' | 'right';
  text_valign: 'top' | 'center' | 'bottom';
  text_wrap: 'none' | 'auto';
  text_font_family: string;
  text_formatting: number;
  force_overlay: boolean;
}

/** The space between two lines, by their places in {@link ScriptDrawings.lines}. */
export interface ScriptLinefill {
  line1: number;
  line2: number;
  color: string | null;
}

export interface ScriptPolyline {
  /** `[x, y, x, y, …]` */
  points: (number | null)[];
  curved: boolean;
  closed: boolean;
  xloc: Place;
  line_color: string | null;
  fill_color: string | null;
  line_style: ScriptLine['style'];
  line_width: number;
  force_overlay: boolean;
}

export interface ScriptCell {
  row: number;
  column: number;
  text: string | null;
  /** Percent of the pane, 0 for as much as the text needs. */
  width: number;
  height: number;
  text_color: string | null;
  text_halign: 'left' | 'center' | 'right';
  text_valign: 'top' | 'center' | 'bottom';
  text_size: TextSize;
  bgcolor: string | null;
  tooltip: string | null;
  text_font_family: string;
  text_formatting: number;
}

export interface ScriptTable {
  /** `top_left` … `bottom_right`. */
  position: string;
  columns: number;
  rows: number;
  bgcolor: string | null;
  frame_color: string | null;
  frame_width: number;
  border_color: string | null;
  border_width: number;
  force_overlay: boolean;
  cells: ScriptCell[];
  /** First column, first row, last column, last row. */
  merged: [number, number, number, number][];
}

export interface ScriptDrawings {
  lines: ScriptLine[];
  labels: ScriptLabel[];
  boxes: ScriptBox[];
  linefills: ScriptLinefill[];
  polylines: ScriptPolyline[];
  tables: ScriptTable[];
}

/** An alert condition with the bars it held on, oldest first. */
export interface ScriptAlert {
  title: string;
  /** With `{{placeholders}}`. */
  message: string;
  bars: number[];
}

/** A line of the console. */
export interface ScriptMessage {
  bar: number;
  level: 'info' | 'warning' | 'error' | 'alert';
  text: string;
}

/** Everything a run gives. */
export interface ScriptRun {
  /** Why it stopped before the last bar; what came before stands. */
  error: (ScriptDiagnostic & { bar: number | null }) | null;
  bars: number;
  /** How its values are written: `inherit`, `price`, `volume`, `percent`. */
  format: string | null;
  precision: number | null;
  mintick: number;
  plots: ScriptPlot[];
  drawings: ScriptDrawings;
  alerts: ScriptAlert[];
  messages: ScriptMessage[];
  /** Which inputs can be changed, in the order of {@link ScriptInfo.inputs}. */
  active: boolean[];
}

/** Raw exports of a build. */
export interface RawScriptCore {
  scriptCheck(source: string): string;
  scriptReference(): string;
  scriptRun(
    source: string,
    optionsJson: string,
    tsOpenMs: Float64Array,
    open: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
  ): { readonly summary: string; readonly numbers: Float64Array; readonly colors: Uint32Array; free?(): void };
}

const NO_DRAWINGS: ScriptDrawings = { lines: [], labels: [], boxes: [], linefills: [], polylines: [], tables: [] };

const f64 = (values: ArrayLike<number>): Float64Array => (values instanceof Float64Array ? values : Float64Array.from(values));

/** `#RRGGBBAA` as `0xRRGGBBAA`. */
export const scriptColor = (hex: string): number => Number.parseInt(hex.slice(1), 16);

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Offset of a time zone from UTC at an instant, in minutes. */
function offsetAt(zone: string, instant: number): number {
  let formatter = formatters.get(zone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(zone, formatter);
  }
  const minute = Math.floor(instant / 60_000) * 60_000;
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(minute)) parts[part.type] = Number(part.value);
  return (Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute) - minute) / 60_000;
}

/**
 * The offsets of a time zone between two times, `[from (epoch ms), minutes]` each. `null` for a
 * zone the runtime does not know.
 */
export function zoneOffsets(zone: string, from: number, to: number): [number, number][] | null {
  try {
    // A day of margin: scripts ask about the start of a day or a session as well.
    let at = from - 40 * DAY_MS;
    let offset = offsetAt(zone, at);
    const table: [number, number][] = [[at, offset]];
    const end = to + 40 * DAY_MS;
    while (at < end) {
      const next = Math.min(at + 10 * DAY_MS, end);
      const after = offsetAt(zone, next);
      if (after !== offset) {
        let [low, high] = [at, next];
        while (high - low > 60_000) {
          const middle = Math.floor((low + high) / 120_000) * 60_000;
          if (offsetAt(zone, middle) === offset) low = middle;
          else high = middle;
        }
        table.push([Math.ceil(high / 60_000) * 60_000, after]);
        offset = after;
      }
      at = next;
    }
    return table;
  } catch {
    return null;
  }
}

/** The typed script API over a build's raw exports. */
export function scriptApi(core: () => RawScriptCore) {
  let reference: ScriptReference | null = null;
  const check = (source: string): ScriptInfo => JSON.parse(core().scriptCheck(source)) as ScriptInfo;
  return {
    /** Reads a script: its settings, plots, alert conditions and mistakes. Never throws. */
    scriptCheck: check,

    /** The functions, variables and constants of the language, with their help. */
    scriptReference(): ScriptReference {
      reference ??= JSON.parse(core().scriptReference()) as ScriptReference;
      return reference;
    },

    /**
     * Runs a script over bars. Mistakes in the script and errors while it runs are in the
     * result's `error`; throws only when bars or options do not fit.
     */
    scriptRun(source: string, bars: ScriptBars, options: ScriptOptions = {}): ScriptRun {
      const ts = f64(bars.tsOpenMs);
      const zones: Record<string, [number, number][]> = {};
      if (ts.length > 0) {
        for (const zone of new Set([...check(source).zones, options.timezone ?? 'UTC'])) {
          const table = zone === 'UTC' ? null : zoneOffsets(zone, ts[0]!, ts[ts.length - 1]!);
          if (table !== null) zones[zone] = table;
        }
      }
      const raw = core().scriptRun(
        source,
        JSON.stringify({ ...options, zones }),
        ts,
        f64(bars.open),
        f64(bars.high),
        f64(bars.low),
        f64(bars.close),
        f64(bars.volume),
      );
      const summary = JSON.parse(raw.summary) as Omit<ScriptRun, 'plots'> & {
        plots: (Omit<ScriptPlot, 'numbers' | 'colors'> & { numbers: number; colors: (string | null)[] })[];
      };
      const { numbers, colors } = raw;
      raw.free?.();
      let [number, color] = [0, 0];
      const plots = summary.plots.map((plot) => ({
        ...plot,
        numbers: Array.from({ length: plot.numbers }, () => numbers.subarray(number, (number += summary.bars))),
        colors: plot.colors.map((hex) => (hex === null ? colors.subarray(color, (color += summary.bars)) : scriptColor(hex))),
      }));
      return { ...summary, drawings: { ...NO_DRAWINGS, ...summary.drawings }, plots };
    },
  };
}
