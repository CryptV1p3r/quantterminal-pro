/** Scripts as the chart's indicators: what a run gives, with the instance's settings, among the built-in ones. */

import type { IndicatorSpec, ScriptInfo } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import type { PaneIndicators } from '../indicators/compute.ts';
import type { ChartIndicator, IndicatorInstance } from '../indicators/instance.ts';
import { SERIES_COLORS } from '../ui/palette.ts';
import { scriptIdOf, scriptIndicatorId } from './ids.ts';
import { checkScript, inputValues, type UserScript } from './model.ts';
import type { ScriptResult, ScriptRunner, ScriptWant } from './runner.ts';
import { legendSeries, plotLooks, scriptScene, type ScriptScene } from './scene.ts';

/** What a script adds to an indicator on a chart. */
export interface ScriptOnChart {
  /** `null` until its first run is done. */
  scene: ScriptScene | null;
  /** Place of the scene's first bar on the chart. */
  shift: number;
  /** The first run, or one with changed code or inputs, is under way. */
  pending: boolean;
  /** Why it shows nothing, or stopped before the newest bar. */
  error: string | null;
  format: string | null;
  precision: number | null;
  result: ScriptResult | null;
}

/** A pane as far as its scripts go. */
export interface ScriptPane {
  id: string;
  instances: readonly IndicatorInstance[];
  /** Identity of the bars. */
  key: string;
  bars: readonly NormalizedBar[];
  replayed: boolean;
}

const sources = new Map<string, number>();
/** A short name for a text, the same for the same text. */
function numberOf(source: string): number {
  let n = sources.get(source);
  if (n === undefined) {
    n = sources.size;
    sources.set(source, n);
  }
  return n;
}

const workKey = (series: string, source: string, params: IndicatorInstance['params']): string => JSON.stringify([series, numberOf(source), Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1))]);

/** The runs the panes need; an instance whose script is gone or has mistakes needs none. */
export function scriptWants(panes: readonly ScriptPane[], scripts: ReadonlyMap<string, UserScript>): ScriptWant[] {
  const wants = new Map<string, ScriptWant>();
  for (const { instances, key: series, bars, replayed } of panes) {
    for (const { id, params } of instances) {
      const script = scripts.get(scriptIdOf(id) ?? '');
      if (script === undefined || bars.length === 0) continue;
      const info = checkScript(script.source);
      if (!info.ok) continue;
      const key = workKey(series, script.source, params);
      if (!wants.has(key)) wants.set(key, { key, source: script.source, bars, inputs: inputValues(info, params), replayed });
    }
  }
  return [...wants.values()];
}

/** Longest list of inputs the legend spells out. */
const LEGEND_INPUTS = 28;

/** The inputs a legend shows: numbers and choices, when they are few. */
function legendInputs(info: ScriptInfo, values: ReturnType<typeof inputValues>): string {
  const texts = info.inputs.flatMap((input) => {
    const value = values[input.id];
    if (value === null || value === undefined || typeof value === 'boolean' || input.kind === 'color' || input.kind === 'text_area' || (input.kind === 'source' && value === 'close')) return [];
    return [input.options?.find((o) => o.value === value)?.label ?? String(value)];
  });
  const text = texts.join(' ');
  return text.length <= LEGEND_INPUTS ? text : '';
}

const specOf = (instance: Pick<IndicatorInstance, 'id'>, name: string, overlay: boolean, outputs: string[]): IndicatorSpec => ({
  id: instance.id,
  name,
  category: 'script',
  overlay,
  inputs: [],
  params: [],
  outputs,
  reference: 'definitional',
});

/** A script as the list of indicators shows it. */
export const scriptSpec = (script: UserScript): IndicatorSpec => specOf({ id: scriptIndicatorId(script.id) }, script.name, checkScript(script.source).overlay, []);

const LEGEND_COLORS = SERIES_COLORS;

interface Shown {
  /** The series and the result last shown for an instance of a pane. */
  series: string;
  result: ScriptResult;
}

/** Turns runs into indicators and remembers what each pane showed last. */
export class ScriptCharts {
  private shown = new Map<string, Shown>();
  private built = new WeakMap<ScriptResult, Map<string, ChartIndicator>>();

  /** The indicators of one pane's scripts by instance key, for {@link withScripts}. */
  pane(pane: ScriptPane, scripts: ReadonlyMap<string, UserScript>, runner: ScriptRunner, loaded: boolean): Map<string, ChartIndicator> {
    const out = new Map<string, ChartIndicator>();
    for (const instance of pane.instances) {
      const id = scriptIdOf(instance.id);
      if (id === null) continue;
      out.set(instance.key, this.indicator(pane, instance, scripts.get(id), runner, loaded));
    }
    return out;
  }

  /** Forgets what panes that are gone showed. */
  retain(keys: ReadonlySet<string>): void {
    for (const key of this.shown.keys()) if (!keys.has(key)) this.shown.delete(key);
  }

  private indicator(pane: ScriptPane, instance: IndicatorInstance, script: UserScript | undefined, runner: ScriptRunner, loaded: boolean): ChartIndicator {
    if (script === undefined) return empty(instance, 'Script', '', true, loaded ? 'This script was deleted.' : null, !loaded);
    const info = checkScript(script.source);
    const inputs = legendInputs(info, inputValues(info, instance.params));
    const short = info.short_title || info.title || script.name;
    const mistake = info.diagnostics.find((d) => d.severity === 'error');
    if (mistake !== undefined) return empty(instance, short, inputs, info.overlay, `Line ${mistake.line}: ${mistake.message}`, false);
    const key = workKey(pane.key, script.source, instance.params);
    const place = `${pane.id}/${instance.key}`;
    const fresh = runner.result(key);
    const before = this.shown.get(place);
    if (fresh !== null) this.shown.set(place, { series: pane.key, result: fresh });
    else if (before !== undefined && before.series !== pane.key) this.shown.delete(place);
    // While changed code or inputs run, the chart keeps what it had of this series.
    const result = fresh ?? (before?.series === pane.key ? before.result : null);
    const failure = runner.error(key);
    if (result === null) return empty(instance, short, inputs, info.overlay, failure, failure === null);
    const shift = placeOf(pane.bars, result.from);
    const pending = fresh === null && failure === null;
    const memo = JSON.stringify([instance, shift, pending, failure, short, inputs]);
    const known = this.built.get(result) ?? new Map<string, ChartIndicator>();
    this.built.set(result, known);
    let built = known.get(memo);
    if (built === undefined) {
      built = charted(instance, info, result, shift, pending, failure, short, inputs);
      known.set(memo, built);
    }
    return built;
  }
}

/** The bar that opened at `time`, or −1 when the chart does not have it. */
function placeOf(bars: readonly NormalizedBar[], time: number): number {
  let [low, high] = [0, bars.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    const at = bars[middle]?.ts_open ?? 0;
    if (at === time) return middle;
    if (at < time) low = middle + 1;
    else high = middle - 1;
  }
  return -1;
}

function empty(instance: IndicatorInstance, short: string, inputs: string, overlay: boolean, error: string | null, pending: boolean): ChartIndicator {
  return {
    key: instance.key,
    spec: specOf(instance, short, overlay, []),
    series: [],
    look: { short, plots: {}, levels: [], zone: null, fills: [] },
    title: { short, inputs },
    params: instance.params,
    hidden: instance.hidden,
    script: { scene: null, shift: 0, pending, error, format: null, precision: null, result: null },
  };
}

function charted(instance: IndicatorInstance, info: ScriptInfo, result: ScriptResult, shift: number, pending: boolean, failure: string | null, short: string, inputs: string): ChartIndicator {
  const { run } = result;
  const series = legendSeries(run).map((s) => ({ ...s, offset: s.offset + shift }));
  const mistake = run.error === null ? null : `Line ${run.error.line}: ${run.error.message}`;
  return {
    key: instance.key,
    spec: specOf(instance, info.title || short, info.overlay, series.map((s) => s.name)),
    series,
    look: { short, plots: plotLooks(run, instance.styles, LEGEND_COLORS), levels: [], zone: null, fills: [] },
    title: { short, inputs },
    params: instance.params,
    hidden: instance.hidden,
    script: { scene: shift < 0 ? null : scriptScene(run, result.from, info, instance.styles), shift, pending, error: failure ?? mistake, format: run.format, precision: run.precision, result },
  };
}

/** The pane's indicators in the order the user has them, scripts among the others. */
export function withScripts(instances: readonly IndicatorInstance[], base: PaneIndicators, scripts: ReadonlyMap<string, ChartIndicator>): PaneIndicators {
  if (scripts.size === 0) return base;
  const known = new Map(base.indicators.map((i) => [i.key, i]));
  return { indicators: instances.flatMap((i) => scripts.get(i.key) ?? known.get(i.key) ?? []), errors: base.errors };
}
