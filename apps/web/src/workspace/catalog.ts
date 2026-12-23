/**
 * What the data offers each pane: instruments (`symbol@venue`), the timeframes each one can be
 * shown in (native or resampled), and the bars for a pane, resampled once and cached. Series of
 * the lake are listed whether or not their bars are in memory; `stored` gives the one to read.
 */

import { summarizeBars, timeframeDurationMs, type BarSeriesSummary, type NormalizedBar } from '@quantterminal/sdk';

import { isStored, type CatalogSeries, type StoredSeries } from '../data/lakeSeries.ts';
import { TIMEFRAMES, canResample, resample } from './resample.ts';
import type { Available } from './state.ts';

/** `symbol@venue` of a bar. */
export function instrumentOf(bar: Pick<NormalizedBar, 'symbol' | 'venue'>): string {
  return `${bar.symbol}@${bar.venue}`;
}

/** Bars for one pane, with the key of the series they were built from. */
export interface ResolvedBars {
  /** `symbol@venue timeframe` of what the pane shows. */
  key: string;
  bars: NormalizedBar[];
  /** The timeframe the bars were aggregated from, when resampled. */
  resampledFrom: string | null;
}

const duration = (tf: string) => timeframeDurationMs(tf) ?? Number.POSITIVE_INFINITY;

/** Resampled bars per source array, so catalogs rebuilt for other series (live ticks) reuse them. */
const resampled = new WeakMap<readonly NormalizedBar[], Map<string, NormalizedBar[]>>();

function resampleCached(source: readonly NormalizedBar[], timeframe: string): NormalizedBar[] {
  let byTimeframe = resampled.get(source);
  if (byTimeframe === undefined) {
    byTimeframe = new Map();
    resampled.set(source, byTimeframe);
  }
  let bars = byTimeframe.get(timeframe);
  if (bars === undefined) {
    bars = resample(source, timeframe);
    byTimeframe.set(timeframe, bars);
  }
  return bars;
}

/** Summaries of bars in memory, once per array (a live series is a new array when it changes). */
const summarized = new WeakMap<readonly NormalizedBar[], BarSeriesSummary | null>();

/** What a series covers and how its last day went, whether or not its bars are in memory. */
export function summaryOf(series: CatalogSeries): BarSeriesSummary | null {
  if (isStored(series)) return series.summary;
  let summary = summarized.get(series.bars);
  if (summary === undefined) {
    summary = summarizeBars(series.bars);
    summarized.set(series.bars, summary);
  }
  return summary;
}

interface Entry {
  series: CatalogSeries;
  timeframe: string;
}

export class SeriesCatalog {
  /** Each instrument's series, finest first. */
  private readonly byInstrument = new Map<string, Entry[]>();
  private readonly cache = new Map<string, ResolvedBars>();

  constructor(readonly series: readonly CatalogSeries[]) {
    for (const s of series) {
      const id = isStored(s) ? s.summary : s.bars[0];
      if (id === undefined) continue;
      const list = this.byInstrument.get(instrumentOf(id)) ?? [];
      list.push({ series: s, timeframe: id.timeframe });
      this.byInstrument.set(instrumentOf(id), list);
    }
    for (const list of this.byInstrument.values()) list.sort((a, b) => duration(a.timeframe) - duration(b.timeframe));
  }

  /** Instruments, sorted. */
  get instruments(): string[] {
    return [...this.byInstrument.keys()].sort();
  }

  /** Each instrument with its finest native timeframe, for filling panes. */
  get available(): Available[] {
    return this.instruments.map((instrument) => ({
      instrument,
      timeframe: this.byInstrument.get(instrument)?.[0]?.timeframe ?? '',
    }));
  }

  /** Timeframes `instrument` can be shown in, finest first. */
  timeframes(instrument: string): string[] {
    const native = (this.byInstrument.get(instrument) ?? []).map((e) => e.timeframe);
    const out = new Set(native);
    for (const tf of TIMEFRAMES) if (native.some((n) => canResample(n, tf))) out.add(tf);
    return [...out].sort((a, b) => duration(a) - duration(b));
  }

  /** The native series of `timeframe` (the finest when `null`), or the coarsest that aggregates into it. */
  private sourceOf(instrument: string | null, timeframe: string | null): Entry | null {
    const list = instrument === null ? undefined : this.byInstrument.get(instrument);
    if (list === undefined) return null;
    if (timeframe === null) return list[0] ?? null;
    return list.find((e) => e.timeframe === timeframe) ?? [...list].reverse().find((e) => canResample(e.timeframe, timeframe)) ?? null;
  }

  /** Whether `instrument` can be shown in `timeframe`, its bars in memory or not. */
  has(instrument: string, timeframe: string): boolean {
    return this.sourceOf(instrument, timeframe) !== null;
  }

  /** `timeframe` when `instrument` can be shown in it, otherwise the next coarser one it has, or its coarsest. */
  nearest(instrument: string, timeframe: string): string | null {
    if (this.has(instrument, timeframe)) return timeframe;
    const offered = this.timeframes(instrument);
    return offered.find((tf) => duration(tf) > duration(timeframe)) ?? offered.at(-1) ?? null;
  }

  /** The lake series behind `instrument` in `timeframe`; `null` when there is none or it is not the lake's. */
  stored(instrument: string | null, timeframe: string | null): StoredSeries | null {
    const series = this.sourceOf(instrument, timeframe)?.series;
    return series !== undefined && isStored(series) ? series : null;
  }

  /** What the series behind `instrument` in `timeframe` covers (the finest one when `null`). */
  summary(instrument: string, timeframe: string | null): BarSeriesSummary | null {
    const source = this.sourceOf(instrument, timeframe);
    return source === null ? null : summaryOf(source.series);
  }

  /**
   * Bars of `instrument` in `timeframe`: the native series when there is one, otherwise built
   * from the coarsest native series that aggregates into it. `null` when neither exists, or
   * while the lake's bars are not in memory.
   */
  resolve(instrument: string | null, timeframe: string | null): ResolvedBars | null {
    const source = this.sourceOf(instrument, timeframe);
    if (source === null || source.series.bars === null) return null;
    const tf = timeframe ?? source.timeframe;
    const key = `${instrument} ${tf}`;
    let resolved = this.cache.get(key);
    if (resolved === undefined) {
      const { bars } = source.series;
      resolved = source.timeframe === tf ? { key, bars, resampledFrom: null } : { key, bars: resampleCached(bars, tf), resampledFrom: source.timeframe };
      this.cache.set(key, resolved);
    }
    return resolved;
  }
}
