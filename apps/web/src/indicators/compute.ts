/**
 * Indicators of a chart, computed by the Rust core and cached per bar array: panes that show the
 * same bars share the work, changing a colour computes nothing again, and an unchanged pane keeps
 * the same objects so nothing is redrawn.
 */

import { computeIndicator, type BarArrays, type IndicatorParams, type IndicatorSeries, type IndicatorSpec } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import { chartIndicator, type ChartIndicator, type IndicatorInstance, type ParamValue } from './instance.ts';
import { toBarArrays, zigzagLine } from './series.ts';
import { VISIBLE_PROFILE } from './visibleProfile.ts';

export interface PaneIndicators {
  indicators: ChartIndicator[];
  errors: string[];
}
export const NO_PANE_INDICATORS: PaneIndicators = { indicators: [], errors: [] };

interface BarCache {
  arrays: BarArrays | null;
  /** Series, or the error that stopped them, by indicator id and inputs. */
  series: Map<string, IndicatorSeries[] | string>;
  results: Map<string, PaneIndicators>;
}
const caches = new WeakMap<readonly NormalizedBar[], BarCache>();

const cacheOf = (bars: readonly NormalizedBar[]): BarCache => {
  let cache = caches.get(bars);
  if (cache === undefined) {
    cache = { arrays: null, series: new Map(), results: new Map() };
    caches.set(bars, cache);
  }
  return cache;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The outputs of a catalog indicator over `bars` as the core gives them, or the error that stopped it. */
export function indicatorOutputs(id: string, params: Record<string, ParamValue>, bars: readonly NormalizedBar[]): IndicatorSeries[] | string {
  const cache = cacheOf(bars);
  const inputs = JSON.stringify([id, params]);
  let series = cache.series.get(inputs);
  if (series === undefined) {
    try {
      cache.arrays ??= toBarArrays(bars);
      series = computeIndicator(id, params as IndicatorParams, cache.arrays);
    } catch (error) {
      series = message(error);
    }
    cache.series.set(inputs, series);
  }
  return series;
}

/** The indicators of `instances` over `bars`, and the errors of those that failed. */
export function computePaneIndicators(catalog: readonly IndicatorSpec[], bars: readonly NormalizedBar[], instances: readonly IndicatorInstance[]): PaneIndicators {
  if (instances.length === 0 || bars.length === 0) return NO_PANE_INDICATORS;
  const cache = cacheOf(bars);
  const key = JSON.stringify(instances);
  const known = cache.results.get(key);
  if (known !== undefined) return known;
  const indicators: ChartIndicator[] = [];
  const errors: string[] = [];
  for (const instance of instances) {
    const spec = catalog.find((s) => s.id === instance.id);
    if (spec === undefined) {
      errors.push(`unknown indicator ${instance.id}`);
      continue;
    }
    // The visible range profile is computed while drawing.
    const series = spec.id === VISIBLE_PROFILE.id ? [] : indicatorOutputs(spec.id, instance.params, bars);
    if (typeof series === 'string') errors.push(series);
    else indicators.push(chartIndicator(spec, instance, spec.id === 'zigzag' ? zigzagLine(series) : series));
  }
  const out = { indicators, errors };
  cache.results.set(key, out);
  return out;
}
