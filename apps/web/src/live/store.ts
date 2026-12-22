/**
 * Live bars on the page: every streamed series as one array (cached lake bars, REST history and
 * the forming bar), updated in place by the feed, with two ways out:
 *
 * - a tap for chart panes: `latest(key)` is the newest bar and `subscribe(key)` says it changed,
 *   so panes apply ticks themselves (batched per animation frame) without React re-rendering;
 * - `snapshot()` for React: one array per series, copied only when that series changed, which
 *   keeps the objects of unchanged bars (a pane then appends instead of reloading).
 */

import { mergeBars, type BarUpdate, type HistoryUpdate } from '@quantterminal/sdk/live';
import type { NormalizedBar } from '@quantterminal/sdk';

import type { BarSeries } from '../data/loadBars.ts';

/** What a chart pane reads the newest bar from. */
export interface LiveTap {
  latest(key: string): NormalizedBar | null;
  subscribe(key: string, listener: () => void): () => void;
}

interface Entry {
  bars: NormalizedBar[];
  /** `ts_open` of the bar still forming, if any. */
  forming: number | null;
  /** Bumped on every change; `copyVersion` is the version `copy` was taken at. */
  version: number;
  copy: NormalizedBar[] | null;
  copyVersion: number;
}

export interface Change {
  /** Closed bars to persist. */
  closed: NormalizedBar[];
  /** Bars were added or replaced before the newest one (React should re-render now). */
  structural: boolean;
}

export class LiveSeriesStore implements LiveTap {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Map<string, Set<() => void>>();

  get keys(): string[] {
    return [...this.entries.keys()];
  }

  has(key: string): boolean {
    return (this.entries.get(key)?.bars.length ?? 0) > 0;
  }

  bars(key: string): readonly NormalizedBar[] {
    return this.entries.get(key)?.bars ?? [];
  }

  latest(key: string): NormalizedBar | null {
    return this.entries.get(key)?.bars.at(-1) ?? null;
  }

  oldest(key: string): number | null {
    return this.entries.get(key)?.bars[0]?.ts_open ?? null;
  }

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(key);
    };
  }

  private entry(key: string): Entry {
    let e = this.entries.get(key);
    if (e === undefined) {
      e = { bars: [], forming: null, version: 0, copy: null, copyVersion: -1 };
      this.entries.set(key, e);
    }
    return e;
  }

  private notify(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  /** Bars already stored (the lake) under what the feed brings: the feed wins where both have a bar. */
  seed(key: string, stored: readonly NormalizedBar[]): Change {
    if (stored.length === 0) return { closed: [], structural: false };
    const e = this.entry(key);
    e.bars = mergeBars(stored, e.bars);
    e.version += 1;
    this.notify(key);
    return { closed: [], structural: true };
  }

  /** A REST page (initial backfill, older page, gap fill, close confirmation). */
  history(key: string, update: HistoryUpdate): Change {
    const e = this.entry(key);
    // After a gap too long to fill, only the newest page counts: older bars page in on scroll.
    e.bars = update.reason === 'reset' && update.bars.length > 0 ? mergeBars([], update.bars) : mergeBars(e.bars, update.bars);
    if (update.forming !== null && (e.forming === null || update.forming >= e.forming)) e.forming = update.forming;
    const newest = e.bars.at(-1)?.ts_open ?? null;
    if (e.forming !== null && newest !== null && newest > e.forming) e.forming = null;
    e.version += 1;
    this.notify(key);
    return { closed: update.bars.filter((b) => b.ts_open !== update.forming), structural: true };
  }

  /** Feed updates: the forming bar ticks, closes (final) or a new one opens. */
  updates(key: string, updates: readonly BarUpdate[]): Change {
    const e = this.entry(key);
    const closed: NormalizedBar[] = [];
    let structural = false;
    for (const { bar, final } of updates) {
      const list = e.bars;
      const last = list.at(-1);
      if (last === undefined || bar.ts_open > last.ts_open) {
        list.push(bar);
        structural = true;
      } else if (bar.ts_open === last.ts_open) {
        list[list.length - 1] = bar;
      } else {
        // A late correction of an older bar (a final kline after the next bar opened).
        let lo = 0;
        let hi = list.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if ((list[mid] as NormalizedBar).ts_open < bar.ts_open) lo = mid + 1;
          else hi = mid;
        }
        if ((list[lo] as NormalizedBar).ts_open === bar.ts_open) list[lo] = bar;
        else list.splice(lo, 0, bar);
        structural = true;
      }
      if (final) {
        closed.push(bar);
        if (e.forming === bar.ts_open) e.forming = null;
        structural = true;
      } else if (e.forming === null || bar.ts_open >= e.forming) {
        e.forming = bar.ts_open;
      }
    }
    if (updates.length > 0) {
      e.version += 1;
      this.notify(key);
    }
    return { closed, structural };
  }

  forming(key: string): number | null {
    return this.entries.get(key)?.forming ?? null;
  }

  /** One array per series, recopied only for series that changed since the last snapshot. */
  snapshot(): BarSeries[] {
    const out: BarSeries[] = [];
    for (const [key, e] of this.entries) {
      if (e.bars.length === 0) continue;
      if (e.copy === null || e.copyVersion !== e.version) {
        e.copy = e.bars.slice();
        e.copyVersion = e.version;
      }
      out.push({ key, bars: e.copy });
    }
    return out;
  }
}
