/**
 * An indicator on a chart: which catalog entry it is, the settings the user changed (inputs, and
 * the look of each output), and whether it is shown. Only changes are stored, so a saved chart
 * follows the catalog's defaults and stays small.
 */

import type { IndicatorSeries, IndicatorSpec, ParamSpec } from '@quantterminal/quant-wasm';

import type { ScriptOnChart } from '../scripts/charted.ts';
import { scriptIdOf } from '../scripts/ids.ts';
import { DASHES, PATTERN_MARKS, PLOT_KINDS, defaultLook, type IndicatorLook, type PlotLook } from './looks.ts';

/** Scripts have switches too. */
export type ParamValue = number | string | boolean;

/** The user's changes to how an output is drawn. */
export type OutputStyle = Partial<Pick<PlotLook, 'kind' | 'color' | 'width' | 'dash' | 'hidden'>>;

export interface IndicatorInstance {
  /** Unique in the workspace: the same indicator can be added twice. */
  key: string;
  /** Catalog id. */
  id: string;
  /** Inputs that differ from the catalog's defaults. */
  params: Record<string, ParamValue>;
  /** Changes to the default look, by output name. */
  styles: Record<string, OutputStyle>;
  hidden: boolean;
  /** Where its colour starts in the hand-out order. */
  tint: number;
  /** Alerts of a script that are on, by the title of their condition: at the close of a bar, or as soon as it holds. */
  alerts?: Record<string, AlertMoment>;
}

export const ALERT_MOMENTS = ['close', 'now'] as const;
export type AlertMoment = (typeof ALERT_MOMENTS)[number];

export type IndicatorChange = Partial<Pick<IndicatorInstance, 'params' | 'styles' | 'hidden' | 'alerts'>>;

export function newInstance(id: string, key: string, tint = 0): IndicatorInstance {
  return { key, id, params: {}, styles: {}, hidden: false, tint };
}

/** Every input with the instance's value or the default. */
export function paramValues(spec: Pick<IndicatorSpec, 'params'>, instance: Pick<IndicatorInstance, 'params'>): Record<string, ParamValue> {
  return Object.fromEntries(spec.params.map((p) => [p.name, instance.params[p.name] ?? p.default]));
}

/** `value` as `param` accepts it (clamped, whole when it must be), or `null` when it cannot be read. */
export function readParam(param: ParamSpec, value: ParamValue): ParamValue | null {
  if (param.type === 'choice') return param.options.includes(String(value)) ? String(value) : null;
  const n = typeof value === 'number' ? value : typeof value === 'boolean' || value.trim() === '' ? Number.NaN : Number(value);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.min(param.max, Math.max(param.min, n));
  return param.type === 'int' ? Math.round(clamped) : clamped;
}

/** The params worth storing: those that differ from the defaults. */
export function changedParams(spec: Pick<IndicatorSpec, 'params'>, values: Record<string, ParamValue>): Record<string, ParamValue> {
  return Object.fromEntries(
    spec.params.flatMap((p) => {
      const raw = values[p.name];
      const value = raw === undefined ? null : readParam(p, raw);
      return value === null || value === p.default ? [] : [[p.name, value] as const];
    }),
  );
}

/** The look of an instance: the catalog's with the user's changes over it. */
export function lookOf(spec: IndicatorSpec, instance: Pick<IndicatorInstance, 'styles' | 'tint'>): IndicatorLook {
  const base = defaultLook(spec, instance.tint);
  const plots = Object.fromEntries(
    Object.entries(base.plots).map(([output, plot]) => {
      const change = instance.styles[output];
      if (change === undefined) return [output, plot];
      // A colour picked by the user replaces colours that follow the value.
      const { tone, toneBy, ...rest } = plot;
      return [output, change.color === undefined ? { ...plot, ...change } : { ...rest, ...change }];
    }),
  );
  return { ...base, plots };
}

/** `sma` → `SMA`, `traditional` → `Traditional`; `hl2` and its like as traders write them. */
export function optionLabel(option: string): string {
  if (/^(sma|ema|dm)$/.test(option)) return option.toUpperCase();
  return /\d/.test(option) ? option : option.charAt(0).toUpperCase() + option.slice(1);
}

/** `span_a` → `Span a`; a lone `value` is called what the indicator is. */
export function outputLabel(spec: Pick<IndicatorSpec, 'outputs' | 'name'>, output: string): string {
  if (output === 'value') return spec.outputs.length === 1 ? 'Line' : 'Main line';
  if (/^[kd]$/.test(output)) return `%${output.toUpperCase()}`;
  if (/^(macd|adx|cci|[rs]\d)$/.test(output)) return output.toUpperCase();
  if (output.endsWith('_di')) return output.startsWith('plus') ? '+DI' : '−DI';
  const text = output.replaceAll('_', ' ').replace(/ (\w)$/, (_, letter: string) => ` ${letter.toUpperCase()}`);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `BB 20 2`, `EMA 50 hl2`: the short name with the inputs, a closing-price source left out. */
export function instanceTitle(spec: IndicatorSpec, instance: Pick<IndicatorInstance, 'params' | 'styles' | 'tint'>): { short: string; inputs: string } {
  const values = paramValues(spec, instance);
  // The price an indicator reads comes last, and only when it is not the close.
  const source = values.source === undefined || values.source === 'close' ? [] : [String(values.source)];
  const inputs = [
    ...spec.params.flatMap((p) => {
      const value = values[p.name];
      if (value === undefined || p.name === 'source') return [];
      return [typeof value === 'string' ? optionLabel(value) : String(value)];
    }),
    ...source,
  ];
  // A pattern's letters are what its marks on the chart read.
  return { short: lookOf(spec, instance).short, inputs: PATTERN_MARKS[spec.id] ?? inputs.join(' ') };
}

/** An indicator computed for a chart's bars, with everything needed to draw it. */
export interface ChartIndicator {
  key: string;
  spec: IndicatorSpec;
  series: IndicatorSeries[];
  look: IndicatorLook;
  title: { short: string; inputs: string };
  /** Every input, defaults included. */
  params: Record<string, ParamValue>;
  hidden: boolean;
  /** Set for a script of the user, which draws more than its series. */
  script?: ScriptOnChart;
}

/** `series` of an instance, ready to draw. */
export function chartIndicator(spec: IndicatorSpec, instance: IndicatorInstance, series: IndicatorSeries[]): ChartIndicator {
  return { key: instance.key, spec, series, look: lookOf(spec, instance), title: instanceTitle(spec, instance), params: paramValues(spec, instance), hidden: instance.hidden };
}

const COLOR = /^#[0-9a-f]{6}$/i;

function readStyle(value: unknown): OutputStyle | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const out: OutputStyle = {};
  if (typeof v.color === 'string' && COLOR.test(v.color)) out.color = v.color;
  if (v.width === 1 || v.width === 2 || v.width === 3 || v.width === 4) out.width = v.width;
  if (DASHES.includes(v.dash as never)) out.dash = v.dash as (typeof DASHES)[number];
  if (PLOT_KINDS.includes(v.kind as never)) out.kind = v.kind as (typeof PLOT_KINDS)[number];
  if (typeof v.hidden === 'boolean') out.hidden = v.hidden;
  return out;
}

/** Longest texts and most settings an instance may bring; scripts have more of both. */
const LIMITS = { catalog: { entries: 32, text: 32 }, script: { entries: 256, text: 4096 } };

/** A stored value as an instance, or `null` when it is not one (storage and shared documents are untrusted). */
export function readInstance(value: unknown): IndicatorInstance | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.key !== 'string' || v.key === '' || typeof v.id !== 'string' || !/^[a-z0-9_]{1,64}$/.test(v.id)) return null;
  const script = scriptIdOf(v.id) !== null;
  const limit = script ? LIMITS.script : LIMITS.catalog;
  const entries = (x: unknown): [string, unknown][] => (typeof x === 'object' && x !== null ? Object.entries(x).slice(0, limit.entries) : []);
  const isParam = (e: [string, unknown]): e is [string, ParamValue] =>
    (typeof e[1] === 'number' && Number.isFinite(e[1])) || (typeof e[1] === 'string' && e[1].length <= limit.text) || (script && typeof e[1] === 'boolean');
  const alerts = script ? entries(v.alerts).filter((e): e is [string, AlertMoment] => ALERT_MOMENTS.includes(e[1] as AlertMoment)) : [];
  return {
    key: v.key.slice(0, 64),
    id: v.id,
    params: Object.fromEntries(entries(v.params).filter(isParam)),
    styles: Object.fromEntries(entries(v.styles).flatMap(([k, s]) => { const style = readStyle(s); return style === null ? [] : [[k, style] as const]; })),
    hidden: v.hidden === true,
    tint: typeof v.tint === 'number' && Number.isInteger(v.tint) && v.tint >= 0 ? v.tint % 64 : 0,
    ...(alerts.length === 0 ? {} : { alerts: Object.fromEntries(alerts) }),
  };
}
