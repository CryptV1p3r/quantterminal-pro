/**
 * The browser lake's bar series as the workstation uses them: a list of everything stored, read
 * without its bars, and the bars of the series that are on screen. A lake that collects live
 * bars grows by hundreds of thousands of rows; reading them all at startup took seconds and
 * hundreds of megabytes to draw one chart.
 *
 * `want` names the series in use. They are read when they are first wanted, and series that are
 * no longer wanted stay in memory (going back to a chart is instant) until the idle ones hold
 * more than `maxIdleBars`; the longest unused go first.
 */

import type { BarSeriesSummary, DataLake, NormalizedBar } from '@quantterminal/sdk';

import type { BarSeries } from './loadBars.ts';

/** A series of the lake; `bars` is `null` until it is read. */
export interface StoredSeries {
  /** `symbol@venue timeframe` */
  key: string;
  summary: BarSeriesSummary;
  bars: NormalizedBar[] | null;
  /** Why the bars could not be read. */
  error: string | null;
}

/** A series the workstation can show: bars in memory (a file, the live feed) or in the lake. */
export type CatalogSeries = BarSeries | StoredSeries;

export const isStored = (series: CatalogSeries): series is StoredSeries => 'summary' in series;

/** Bars kept for series nothing shows any more: about 60 MB. */
export const MAX_IDLE_BARS = 400_000;

type BarLake = Pick<DataLake, 'barSeries' | 'fetchBars'>;

export const summaryKey = (s: Pick<BarSeriesSummary, 'symbol' | 'venue' | 'timeframe'>): string => `${s.symbol}@${s.venue} ${s.timeframe}`;

export class LakeSeries {
  private readonly lake: BarLake;
  private readonly maxIdleBars: number;
  private summaries = new Map<string, BarSeriesSummary>();
  /** Bars in memory, the longest unused first, with the generation they were read in. */
  private readonly loaded = new Map<string, { bars: NormalizedBar[]; generation: number }>();
  private readonly loading = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  private wanted = new Set<string>();
  /** Bumped by every refresh: bars read before it may be out of date. */
  private generation = 0;
  private current: readonly StoredSeries[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(lake: BarLake, maxIdleBars = MAX_IDLE_BARS) {
    this.lake = lake;
    this.maxIdleBars = maxIdleBars;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Every stored series in key order; the same array until something changes. */
  readonly snapshot = (): readonly StoredSeries[] => this.current;

  /**
   * Reads the list of series again after the lake was written. Bars in use are read again too and
   * stay on screen meanwhile; other bars in memory are dropped.
   */
  async refresh(): Promise<void> {
    this.generation += 1;
    const { generation } = this;
    const found = await this.lake.barSeries();
    if (generation !== this.generation) return; // a newer refresh is on its way
    this.summaries = new Map(found.map((s) => [summaryKey(s), s] as const).sort(([a], [b]) => a.localeCompare(b)));
    this.errors.clear();
    for (const [key, entry] of [...this.loaded]) {
      if (!this.summaries.has(key) || (entry.generation !== generation && !this.wanted.has(key))) this.loaded.delete(key);
    }
    this.publish();
    this.load();
  }

  /** Names the series in use (keys the lake does not hold are ignored) and reads the missing ones. */
  want(keys: readonly string[]): void {
    const before = this.wanted;
    this.wanted = new Set(keys);
    let changed = false;
    for (const key of this.wanted) {
      const entry = this.loaded.get(key);
      if (entry !== undefined) {
        this.loaded.delete(key);
        this.loaded.set(key, entry);
      }
      // A series asked for afresh gets another try.
      if (!before.has(key)) changed = this.errors.delete(key) || changed;
    }
    changed = this.trim() || changed;
    if (changed) this.publish();
    this.load();
  }

  private load(): void {
    for (const key of this.wanted) {
      const summary = this.summaries.get(key);
      if (summary === undefined || this.errors.has(key)) continue;
      if (this.loaded.get(key)?.generation === this.generation || this.loading.get(key) === this.generation) continue;
      void this.read(key, summary);
    }
  }

  private async read(key: string, { symbol, venue, timeframe }: BarSeriesSummary): Promise<void> {
    const { generation } = this;
    this.loading.set(key, generation);
    let bars: NormalizedBar[] = [];
    let error: string | null = null;
    try {
      bars = await this.lake.fetchBars(symbol, venue, timeframe);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (this.loading.get(key) !== generation) return; // read again since, after a refresh
    this.loading.delete(key);
    if (generation !== this.generation) return; // the refresh under way asks for it again
    if (error === null) {
      this.loaded.delete(key);
      this.loaded.set(key, { bars, generation });
      this.trim();
    } else {
      this.errors.set(key, error);
    }
    this.publish();
  }

  /** Drops the longest unused series while the unused ones hold too many bars. */
  private trim(): boolean {
    const idle = [...this.loaded].filter(([key]) => !this.wanted.has(key));
    let held = idle.reduce((sum, [, entry]) => sum + entry.bars.length, 0);
    let dropped = false;
    for (const [key, entry] of idle) {
      if (held <= this.maxIdleBars) break;
      this.loaded.delete(key);
      held -= entry.bars.length;
      dropped = true;
    }
    return dropped;
  }

  private publish(): void {
    const before = new Map(this.current.map((s) => [s.key, s]));
    this.current = [...this.summaries].map(([key, summary]) => {
      const next: StoredSeries = { key, summary, bars: this.loaded.get(key)?.bars ?? null, error: this.errors.get(key) ?? null };
      const known = before.get(key);
      return known !== undefined && known.summary === next.summary && known.bars === next.bars && known.error === next.error ? known : next;
    });
    for (const listener of [...this.listeners]) listener();
  }
}

const byLake = new WeakMap<DataLake, LakeSeries>();

/** The page's one view of a lake's series. */
export function lakeSeriesOf(lake: DataLake): LakeSeries {
  let series = byLake.get(lake);
  if (series === undefined) {
    series = new LakeSeries(lake);
    byLake.set(lake, series);
  }
  return series;
}
