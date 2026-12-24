/** What an alert can compare beside the price: the lines of the chart's indicators and drawings, and the alert a menu starts from. */

import type { NormalizedBar } from '@quantterminal/sdk';

import { DRAWING_LABELS, type Drawing } from '../drawings/model.ts';
import { linesOfDrawing, zoneOfDrawing, zonePhrase } from '../drawings/levels.ts';
import { outputLabel, type ChartIndicator } from '../indicators/instance.ts';
import type { Clause, DrawingRef, IndicatorRef } from './priceAlerts.ts';
import { drawnLevels } from './values.ts';

export interface IndicatorOption {
  key: string;
  label: string;
  ref: IndicatorRef;
  /** It shares the price's scale. */
  onPrice: boolean;
  /** A level to start from: the first one the indicator is read against, else its newest value. */
  start: number | null;
}
export interface DrawingOption {
  key: string;
  label: string;
  ref: DrawingRef;
}

/** What the dialog offers for a market. */
export interface AlertOptions {
  indicators: readonly IndicatorOption[];
  /** Lines that can be crossed. */
  lines: readonly DrawingOption[];
  /** Areas that can be entered and left. */
  zones: readonly DrawingOption[];
  /** The interval on screen. */
  timeframe: string | null;
  intervals: readonly string[];
  /** The chart shows other bars than the market's own, which alerts do not read. */
  otherBars: boolean;
}

export const refKey = (ref: IndicatorRef | DrawingRef): string =>
  JSON.stringify(ref.kind === 'drawing' ? [ref.drawing, ref.line, ref.line2] : [ref.id, Object.entries(ref.params).sort(([a], [b]) => (a < b ? -1 : 1)), ref.output]);

/** `Upper` inside a sentence; `MACD`, `%K` and `+DI` as they are. */
const inName = (label: string): string => (/^[A-Z][a-z]/.test(label) ? `${label.charAt(0).toLowerCase()}${label.slice(1)}` : label);

/** The newest value of an output, short enough to type over. */
function newest(values: ArrayLike<number>): number | null {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const value = values[i] ?? Number.NaN;
    if (Number.isFinite(value)) return Number(value.toPrecision(6));
  }
  return null;
}

/** The lines of the indicators on a chart. Those that are only known bars later cannot be watched. */
export function indicatorOptions(indicators: readonly ChartIndicator[]): IndicatorOption[] {
  const seen = new Set<string>();
  return indicators.flatMap((indicator) => {
    const { spec, series, look, title, params, script } = indicator;
    // A swing of the zigzag stands on one bar only: there is no line to cross.
    if (spec.id === 'zigzag') return [];
    const base = `${title.short} ${title.inputs}`.trim();
    return series.flatMap((s): IndicatorOption[] => {
      const first = script === undefined ? s.offset : s.offset - script.shift;
      if (look.plots[s.name] === undefined || first < 0 || s.name === '') return [];
      const label = script === undefined ? inName(outputLabel(spec, s.name)) : s.name;
      const name = series.length === 1 || label.toLowerCase() === title.short.toLowerCase() ? base : `${base} ${label}`;
      const ref: IndicatorRef = { kind: 'indicator', id: spec.id, params, output: s.name, name };
      const key = refKey(ref);
      // The same indicator twice on a chart is one choice.
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ key, label: name, ref, onPrice: spec.overlay && spec.category !== 'pattern', start: spec.category === 'pattern' ? 0 : (look.levels[0]?.value ?? newest(s.values)) }];
    });
  });
}

/** `Trend line` for the first of its name and `Trend line 2` for the next one. */
function numbered(name: string, seen: Map<string, number>): string {
  const n = (seen.get(name) ?? 0) + 1;
  seen.set(name, n);
  return n === 1 ? name : `${name} ${n}`;
}

/**
 * The lines and areas of `drawings`. With `bars`, a line says where it is now. Drawings of a chart
 * room are left out: any co-editor can move or delete them, and so fire or silence the alert.
 */
export function drawingOptions(drawings: readonly Drawing[], log: boolean, bars: readonly NormalizedBar[] | null = null, format: (price: number) => string = String): { lines: DrawingOption[]; zones: DrawingOption[] } {
  const [lines, zones]: [DrawingOption[], DrawingOption[]] = [[], []];
  const names = new Map<string, number>();
  for (const drawing of drawings) {
    if (drawing.room !== undefined) continue;
    const drawn = linesOfDrawing(drawing);
    if (drawn.length === 0) continue;
    const own = numbered(DRAWING_LABELS[drawing.kind], names);
    for (const line of drawn) {
      const ref: DrawingRef = { kind: 'drawing', drawing: drawing.id, line: line.id, line2: null, log, name: line.phrase };
      const at = bars === null ? null : drawnLevels({ condition: 'crossing', against: ref }, bars, { drawing: () => drawing, outputs: () => null });
      const label = line.name.replace(DRAWING_LABELS[drawing.kind], own);
      lines.push({ key: refKey(ref), label: at === null ? label : `${label} (${format(at.price)})`, ref });
    }
    const zone = zoneOfDrawing(drawing);
    if (zone !== null) {
      const ref: DrawingRef = { kind: 'drawing', drawing: drawing.id, line: zone[0], line2: zone[1], log, name: zonePhrase(drawing.kind) };
      zones.push({ key: refKey(ref), label: own, ref });
    }
  }
  return { lines, zones };
}

/** The condition an alert on `drawing` starts from: the price reaches its likeliest line. */
export function drawingClause(drawing: Drawing, log: boolean): Pick<Clause, 'source' | 'condition' | 'against'> | null {
  const line = drawingOptions([drawing], log).lines[0];
  return line === undefined ? null : { source: null, condition: 'crossing', against: line.ref };
}

/** The condition an alert on `indicator` starts from, and the level where it is held against one. */
export function indicatorClause(indicator: ChartIndicator): (Pick<Clause, 'source' | 'condition' | 'against'> & { price: number | null }) | null {
  const [first, second] = indicatorOptions([indicator]);
  if (first === undefined) return null;
  if (first.onPrice) return { source: null, condition: 'crossing', against: first.ref, price: null };
  // Two lines around zero, such as MACD and its signal, are read against each other.
  if (indicator.look.levels.every((level) => level.value === 0) && second !== undefined) return { source: first.ref, condition: 'crossing', against: second.ref, price: null };
  return { source: first.ref, condition: 'crossing', against: null, price: first.start };
}
