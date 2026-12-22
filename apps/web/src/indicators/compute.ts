/**
 * Indicators of a chart, computed by the Rust core and cached per bar array: panes that show the
 * same bars share the work, changing a colour computes nothing again, and an unchanged pane keeps
 * the same objects so nothing is redrawn.
 */

import { computeIndicator, type BarArrays, type IndicatorParams, type IndicatorSeries, type IndicatorSpec } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import { chartIndicator, type ChartIndicator, type IndicatorInstance } from './instance.ts';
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

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The indicators of `instances` over `bars`, and the errors of those that failed. */
export function computePaneIndicators(catalog: readonly IndicatorSpec[], bars: readonly NormalizedBar[], instances: readonly IndicatorInstance[]): PaneIndicators {
  if (instances.length === 0 || bars.length === 0) return NO_PANE_INDICATORS;
  let cache = caches.get(bars);
  if (cache === undefined) {
    cache = { arrays: null, series: new Map(), results: new Map() };
    caches.set(bars, cache);
  }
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
    const inputs = JSON.stringify([instance.id, instance.params]);
    let series = cache.series.get(inputs);
    if (series === undefined) {
      try {
        cache.arrays ??= toBarArrays(bars);
        // The visible range profile is computed while drawing.
        series = spec.id === VISIBLE_PROFILE.id ? [] : computeIndicator(spec.id, instance.params as IndicatorParams, cache.arrays);
        if (spec.id === 'zigzag') series = zigzagLine(series);
      } catch (error) {
        series = message(error);
      }
      cache.series.set(inputs, series);
    }
    if (typeof series === 'string') errors.push(series);
    else indicators.push(chartIndicator(spec, instance, series));
  }
  const out = { indicators, errors };
  cache.results.set(key, out);
  return out;
}
