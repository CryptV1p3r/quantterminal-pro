/**
 * Loads `NormalizedBar` JSON exports (an array of bars) for charting. Every row goes through
 * the SDK's strict decoder and validator; rejected rows are reported, never charted.
 */

import { DecodeError, decodeNormalizedBar, validateNormalizedBar, type NormalizedBar } from '@quantterminal/sdk';

export interface RejectedRow {
  index: number;
  reason: string;
}

export interface BarSeries {
  /** `symbol@venue timeframe` */
  key: string;
  bars: NormalizedBar[];
}

export interface LoadResult {
  series: BarSeries[];
  rejected: RejectedRow[];
}

export function seriesKey(bar: NormalizedBar): string {
  return `${bar.symbol}@${bar.venue} ${bar.timeframe}`;
}

export function loadBars(text: string): LoadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { series: [], rejected: [{ index: -1, reason: `not JSON: ${message}` }] };
  }
  if (!Array.isArray(parsed)) {
    return { series: [], rejected: [{ index: -1, reason: 'expected a JSON array of NormalizedBar' }] };
  }
  const groups = new Map<string, Map<number, NormalizedBar>>();
  const rejected: RejectedRow[] = [];
  parsed.forEach((raw: unknown, index) => {
    let bar: NormalizedBar;
    try {
      bar = decodeNormalizedBar(raw);
    } catch (error) {
      rejected.push({ index, reason: error instanceof DecodeError ? error.message : String(error) });
      return;
    }
    const issues = validateNormalizedBar(bar);
    if (issues.length > 0) {
      rejected.push({ index, reason: issues.map((i) => `${i.code} at ${i.field}`).join(', ') });
      return;
    }
    const key = seriesKey(bar);
    const series = groups.get(key) ?? new Map<number, NormalizedBar>();
    if (series.has(bar.ts_open)) {
      rejected.push({ index, reason: `duplicate ts_open ${bar.ts_open} in ${key}` });
      return;
    }
    series.set(bar.ts_open, bar);
    groups.set(key, series);
  });
  return { series: sortedSeries(groups), rejected };
}

function sortedSeries(groups: Map<string, Map<number, NormalizedBar>>): BarSeries[] {
  return [...groups.entries()]
    .map(([key, byTime]) => ({ key, bars: [...byTime.values()].sort((a, b) => a.ts_open - b.ts_open) }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** Groups already validated bars (for example from the lake) into series; later duplicates win. */
export function groupSeries(bars: readonly NormalizedBar[]): BarSeries[] {
  const groups = new Map<string, Map<number, NormalizedBar>>();
  for (const bar of bars) {
    const key = seriesKey(bar);
    const series = groups.get(key) ?? new Map<number, NormalizedBar>();
    series.set(bar.ts_open, bar);
    groups.set(key, series);
  }
  return sortedSeries(groups);
}
