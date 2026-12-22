/**
 * Synchronization between chart panes: the crosshair and the visible date range. Panes publish
 * what the user does in them; the hub forwards it to every other pane while the matching sync
 * setting is on. Forwarding is not re-entrant, so a pane that moves because of a forwarded
 * range cannot echo it back.
 */

import type { SyncSettings } from './state.ts';

/** The crosshair at a time (epoch ms) and price, or gone (`time: null`). */
export interface CrosshairEvent {
  source: string;
  instrument: string | null;
  time: number | null;
  price: number | null;
}

/** A visible date range, epoch ms. */
export interface RangeEvent {
  source: string;
  from: number;
  to: number;
}

export interface SyncListener {
  crosshair(event: CrosshairEvent): void;
  range(event: RangeEvent): void;
}

export class SyncHub {
  private readonly listeners = new Map<string, SyncListener>();
  private forwarding = false;
  private readonly taps = new Set<(event: CrosshairEvent) => void>();
  settings: Pick<SyncSettings, 'crosshair' | 'dateRange'> = { crosshair: true, dateRange: false };
  /** The last range a pane published, so a pane that appears can join it. */
  lastRange: RangeEvent | null = null;
  /** The pane whose crosshair the others follow. */
  private leader: string | null = null;

  subscribe(paneId: string, listener: SyncListener): () => void {
    this.listeners.set(paneId, listener);
    return () => {
      if (this.listeners.get(paneId) !== listener) return;
      this.listeners.delete(paneId);
      // A pane that closes under the pointer takes its crosshair with it.
      if (this.leader === paneId) this.publishCrosshair({ source: paneId, instrument: null, time: null, price: null });
    };
  }

  private forward(source: string, send: (listener: SyncListener) => void): void {
    if (this.forwarding) return;
    this.forwarding = true;
    try {
      for (const [id, listener] of this.listeners) if (id !== source) send(listener);
    } finally {
      this.forwarding = false;
    }
  }

  /**
   * Hears every crosshair a pane publishes, whatever the sync settings (the multiplayer layer
   * shares the user's cursor with the room). Returns the unsubscribe function.
   */
  tap(listener: (event: CrosshairEvent) => void): () => void {
    this.taps.add(listener);
    return () => {
      this.taps.delete(listener);
    };
  }

  /**
   * A pane often reports that the pointer left it only after the next pane has the pointer. Such
   * a late report is dropped, or it would take the new crosshair away.
   */
  publishCrosshair(event: CrosshairEvent): void {
    if (!this.forwarding) {
      if (event.time === null && this.leader !== null && this.leader !== event.source) return;
      this.leader = event.time === null ? null : event.source;
      for (const tap of this.taps) tap(event);
    }
    if (!this.settings.crosshair) return;
    this.forward(event.source, (l) => l.crosshair(event));
  }

  publishRange(event: RangeEvent): void {
    if (this.forwarding) return;
    this.lastRange = event;
    if (!this.settings.dateRange) return;
    this.forward(event.source, (l) => l.range(event));
  }
}

/** Index of the last time `<= t` in ascending `times`, or -1 when `t` is before them all. */
export function indexAtOrBefore(times: readonly number[], t: number): number {
  let lo = 0;
  let hi = times.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((times[mid] ?? Number.POSITIVE_INFINITY) <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}
