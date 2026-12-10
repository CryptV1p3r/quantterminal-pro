import { describe, expect, it } from 'vitest';

import { SyncHub, indexAtOrBefore, type CrosshairEvent, type RangeEvent } from './sync.ts';

describe('sync hub', () => {
  it('forwards to the other panes only while the setting is on, without echoes', () => {
    const hub = new SyncHub();
    const seen: string[] = [];
    const panes = ['a', 'b', 'c'];
    for (const id of panes) {
      hub.subscribe(id, {
        crosshair: (e: CrosshairEvent) => seen.push(`${id}<x${e.source}`),
        range: (e: RangeEvent) => {
          seen.push(`${id}<r${e.source}`);
          // A pane that moves in response publishes again; the hub must not forward that.
          hub.publishRange({ ...e, source: id });
        },
      });
    }
    hub.publishCrosshair({ source: 'a', instrument: null, time: 1, price: 2 });
    expect(seen).toEqual(['b<xa', 'c<xa']);
    seen.length = 0;
    hub.publishRange({ source: 'b', from: 0, to: 10 });
    expect(seen).toEqual([]);
    expect(hub.lastRange).toEqual({ source: 'b', from: 0, to: 10 });
    hub.settings = { crosshair: false, dateRange: true };
    hub.publishCrosshair({ source: 'a', instrument: null, time: 1, price: 2 });
    hub.publishRange({ source: 'b', from: 5, to: 15 });
    expect(seen).toEqual(['a<rb', 'c<rb']);
    expect(hub.lastRange?.from).toBe(5);
  });

  it('unsubscribes only its own listener', () => {
    const hub = new SyncHub();
    const calls: string[] = [];
    const off = hub.subscribe('a', { crosshair: () => calls.push('old'), range: () => undefined });
    hub.subscribe('a', { crosshair: () => calls.push('new'), range: () => undefined });
    off();
    hub.publishCrosshair({ source: 'z', instrument: null, time: null, price: null });
    expect(calls).toEqual(['new']);
  });

  it('finds the bar at or before a time', () => {
    const times = [10, 20, 30];
    expect([5, 10, 15, 20, 30, 99].map((t) => indexAtOrBefore(times, t))).toEqual([-1, 0, 0, 1, 2, 2]);
    expect(indexAtOrBefore([], 5)).toBe(-1);
  });
});
