/**
 * Heatmap rows for the instruments in the lake: change over a trailing window (24 hours, or the
 * whole series when it is shorter) and traded value over that window as the tile size.
 */

import { timeframeDurationMs, type NormalizedBar, type SnapshotRow } from '@quantterminal/sdk';

import type { BarSeries } from '../data/loadBars.ts';
import { instrumentOf } from '../workspace/catalog.ts';
import { indexAtOrBefore } from '../workspace/sync.ts';

export const DAY_MS = 86_400_000;

export interface LakeSnapshot {
  rows: SnapshotRow[];
  /** The window the changes cover: the requested one, or the longest series span when shorter. */
  windowMs: number;
}

/** Traded value of a bar: quote volume when reported, else volume times close. */
const traded = (bar: NormalizedBar) => (bar.quote_volume > 0 ? bar.quote_volume : bar.volume * bar.close);

/**
 * One row per instrument from its finest series. `change_pct` is the last close over the close
 * at the window start (or the first open when the series is shorter than the window).
 */
export function lakeSnapshot(series: readonly BarSeries[], windowMs = DAY_MS): LakeSnapshot {
  const finest = new Map<string, NormalizedBar[]>();
  for (const s of series) {
    const first = s.bars[0];
    if (first === undefined) continue;
    const key = instrumentOf(first);
    const known = finest.get(key)?.[0];
    const step = timeframeDurationMs(first.timeframe) ?? Number.POSITIVE_INFINITY;
    if (known === undefined || step < (timeframeDurationMs(known.timeframe) ?? Number.POSITIVE_INFINITY)) {
      finest.set(key, s.bars);
    }
  }
  let covered = 0;
  const rows: SnapshotRow[] = [];
  for (const [instrument, bars] of [...finest.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const last = bars[bars.length - 1];
    const first = bars[0];
    if (last === undefined || first === undefined) continue;
    const step = timeframeDurationMs(last.timeframe) ?? 0;
    const end = last.ts_open + step;
    const start = end - windowMs;
    const times = bars.map((b) => b.ts_open);
    // The bar that closes at or before the window start gives the reference close.
    const ref = start >= first.ts_open + step ? bars[indexAtOrBefore(times, start - step)] : undefined;
    const base = ref?.close ?? first.open;
    const from = ref === undefined ? 0 : indexAtOrBefore(times, start - step) + 1;
    const inWindow = bars.slice(from);
    covered = Math.max(covered, end - (ref === undefined ? first.ts_open : start));
    rows.push({
      universe: 'lake',
      symbol: instrument,
      name: instrument,
      sector: last.asset_class,
      industry: last.venue,
      weight: inWindow.reduce((s, b) => s + traded(b), 0),
      price: last.close,
      change_pct: base > 0 ? last.close / base - 1 : null,
      volume: inWindow.reduce((s, b) => s + b.volume, 0),
      as_of: end,
      source: 'lake',
    });
  }
  return { rows, windowMs: Math.min(windowMs, covered) };
}
