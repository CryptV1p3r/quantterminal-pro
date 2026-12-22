/**
 * Heatmap rows for the instruments in the lake: change over the last 24 hours (or the whole
 * series when it is shorter) and the value traded in them as the tile size. Everything comes from
 * the series' summaries, so no bars are read from the lake for it.
 */

import { timeframeDurationMs, type BarSeriesSummary, type SnapshotRow } from '@quantterminal/sdk';

import type { CatalogSeries } from '../data/lakeSeries.ts';
import { instrumentOf, summaryOf } from '../workspace/catalog.ts';

export const DAY_MS = 86_400_000;

export interface LakeSnapshot {
  rows: SnapshotRow[];
  /** The window the changes cover: a day, or the longest series span when shorter. */
  windowMs: number;
}

const duration = (s: BarSeriesSummary) => timeframeDurationMs(s.timeframe);

/**
 * One row per instrument from its finest series. `change_pct` is the last close over the close
 * a day before it (or the first open when the series is shorter than a day).
 */
export function lakeSnapshot(series: readonly CatalogSeries[]): LakeSnapshot {
  const finest = new Map<string, BarSeriesSummary>();
  for (const s of series) {
    const summary = summaryOf(s);
    if (summary === null) continue;
    const key = instrumentOf(summary);
    const known = finest.get(key);
    if (known === undefined || (duration(summary) ?? Number.POSITIVE_INFINITY) < (duration(known) ?? Number.POSITIVE_INFINITY)) finest.set(key, summary);
  }
  let covered = 0;
  const rows: SnapshotRow[] = [];
  for (const [instrument, s] of [...finest.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const { day } = s;
    const end = s.lastMs + (duration(s) ?? 0);
    const base = day.referenceClose ?? s.firstOpen;
    covered = Math.max(covered, day.referenceClose === null ? end - s.firstMs : DAY_MS);
    rows.push({
      universe: 'lake',
      symbol: instrument,
      name: instrument,
      sector: s.assetClass,
      industry: s.venue,
      weight: day.traded,
      price: s.lastClose,
      change_pct: base > 0 ? s.lastClose / base - 1 : null,
      volume: day.volume,
      as_of: end,
      source: 'lake',
    });
  }
  return { rows, windowMs: Math.min(DAY_MS, covered) };
}
