/**
 * What the loaded data offers each pane: instruments (`symbol@venue`), the timeframes each one
 * can be shown in (native or resampled), and the bars for a pane, resampled once and cached.
 */

import { timeframeDurationMs, type NormalizedBar } from '@quantterminal/sdk';

import type { BarSeries } from '../data/loadBars.ts';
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

export class SeriesCatalog {
  private readonly byInstrument = new Map<string, BarSeries[]>();
  private readonly cache = new Map<string, ResolvedBars>();

  constructor(readonly series: readonly BarSeries[]) {
    for (const s of series) {
      const bar = s.bars[0];
      if (bar === undefined) continue;
      const list = this.byInstrument.get(instrumentOf(bar)) ?? [];
      list.push(s);
      list.sort((a, b) => duration(a.bars[0]?.timeframe ?? '') - duration(b.bars[0]?.timeframe ?? ''));
      this.byInstrument.set(instrumentOf(bar), list);
    }
  }

  /** Instruments, sorted. */
  get instruments(): string[] {
    return [...this.byInstrument.keys()].sort();
  }

  /** Each instrument with its finest native timeframe, for filling panes. */
  get available(): Available[] {
    return this.instruments.map((instrument) => ({
      instrument,
      timeframe: this.byInstrument.get(instrument)?.[0]?.bars[0]?.timeframe ?? '',
    }));
  }

  /** Timeframes `instrument` can be shown in, finest first. */
  timeframes(instrument: string): string[] {
    const native = (this.byInstrument.get(instrument) ?? []).map((s) => s.bars[0]?.timeframe ?? '');
    const out = new Set(native);
    for (const tf of TIMEFRAMES) if (native.some((n) => canResample(n, tf))) out.add(tf);
    return [...out].sort((a, b) => duration(a) - duration(b));
  }

  /**
   * Bars of `instrument` in `timeframe`: the native series when there is one, otherwise the
   * finest native series that aggregates into it. `null` when neither exists.
   */
  resolve(instrument: string | null, timeframe: string | null): ResolvedBars | null {
    if (instrument === null) return null;
    const list = this.byInstrument.get(instrument);
    if (list === undefined || list.length === 0) return null;
    const tf = timeframe ?? list[0]?.bars[0]?.timeframe ?? '';
    const key = `${instrument} ${tf}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const native = list.find((s) => s.bars[0]?.timeframe === tf);
    let resolved: ResolvedBars | null = null;
    if (native !== undefined) {
      resolved = { key, bars: native.bars, resampledFrom: null };
    } else {
      const source = [...list].reverse().find((s) => canResample(s.bars[0]?.timeframe ?? '', tf));
      if (source !== undefined) {
        resolved = { key, bars: resampleCached(source.bars, tf), resampledFrom: source.bars[0]?.timeframe ?? null };
      }
    }
    if (resolved !== null) this.cache.set(key, resolved);
    return resolved;
  }
}
