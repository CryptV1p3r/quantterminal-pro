import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadQuantCoreSync, sessionAnalytics } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { beforeAll, describe, expect, it } from 'vitest';

import { AlertTracker, NO_PANE_SESSIONS, alertMarker, paneSessions } from './compute.ts';
import { DEFAULT_SETUP, allTemplates, customSession, readSetup, sessionAlerts, shadingFor, type SessionSetup } from './model.ts';
import { PALETTE } from '../ui/palette.ts';

beforeAll(() => {
  const wasm = fileURLToPath(new URL('../../../../packages/quant-wasm/pkg/quant_core_bg.wasm', import.meta.url));
  loadQuantCoreSync(readFileSync(wasm));
});

const MON = Date.UTC(2026, 0, 5);
const STEP = 300_000;

/** Five-minute bars over three weekdays, a slow sine with a daily rhythm. */
function fiveMinuteBars(days = 3): NormalizedBar[] {
  return Array.from({ length: (days * 86_400_000) / STEP }, (_, i) => {
    const open = 100 + Math.sin(i / 9) * 2 + i * 0.002;
    const close = 100 + Math.sin((i + 1) / 9) * 2 + (i + 1) * 0.002;
    return {
      symbol: 'BTCUSDT',
      venue: 'binance',
      asset_class: 'CRYPTO',
      timeframe: '5m',
      ts_open: MON + i * STEP,
      open,
      high: Math.max(open, close) + 0.1,
      low: Math.min(open, close) - 0.1,
      close,
      volume: 10 + (i % 7),
      quote_volume: (10 + (i % 7)) * close,
      trades_count: 5,
    };
  });
}

const NY_CASH = customSession({ name: 'NY cash', start: '13:30', end: '20:00', weekdays: [1, 2, 3, 4, 5], color: '#22c55e' }, []);
const setupWith = (changes: Partial<SessionSetup>): SessionSetup => ({ ...DEFAULT_SETUP, custom: [NY_CASH], ...changes });

describe('session setup', () => {
  it('builds custom UTC sessions, overnight ones closing the next day', () => {
    expect(NY_CASH).toMatchObject({ id: 'custom_ny_cash', time_zone: 'UTC', days: 0, weekdays: [1, 2, 3, 4, 5] });
    const night = customSession({ name: 'Night', start: '22:00', end: '02:00', weekdays: [5, 1, 1], color: '#123456' }, ['custom_night']);
    expect(night).toMatchObject({ id: 'custom_night_2', days: 1, weekdays: [1, 5] });
    expect(() => customSession({ name: 'Bad', start: '25:00', end: '02:00', weekdays: [1], color: '#123456' }, [])).toThrow();
  });

  it('reads back stored setups and drops what does not fit', () => {
    expect(readSetup(null)).toBe(DEFAULT_SETUP);
    expect(readSetup('not json')).toBe(DEFAULT_SETUP);
    const stored = readSetup(
      JSON.stringify({
        shaded: ['london', 'nope', NY_CASH.id],
        colors: { london: '#ff0000', tokyo: 'red' },
        custom: [NY_CASH, { id: 'broken' }],
        analytics: NY_CASH.id,
        bands: [1, -2],
        ibMinutes: 30,
        showVwap: false,
        alerts: ['vwap_cross_up', 'made_up'],
      }),
    );
    expect(stored.shaded).toEqual(['london', NY_CASH.id]);
    expect(stored.colors).toEqual({ london: '#ff0000' });
    expect(stored.custom.map((t) => t.id)).toEqual([NY_CASH.id]);
    expect(stored.analytics).toBe(NY_CASH.id);
    expect(stored.bands).toEqual(DEFAULT_SETUP.bands);
    expect(stored.ibMinutes).toBe(30);
    expect(stored.showVwap).toBe(false);
    expect(stored.alerts).toEqual(['vwap_cross_up']);
    expect(allTemplates(stored).find((t) => t.id === 'london')?.color).toBe('#ff0000');
  });

  it('shades one window per session day in the range', () => {
    const windows = shadingFor([NY_CASH], MON, MON + 3 * 86_400_000);
    expect(windows.map((w) => [w.start, w.end])).toEqual(
      [0, 1, 2].map((d) => [MON + d * 86_400_000 + 13.5 * 3_600_000, MON + d * 86_400_000 + 20 * 3_600_000]),
    );
  });
});

describe('paneSessions', () => {
  const bars = fiveMinuteBars();

  it('anchors VWAP, σ bands, IB and profiles to each session', () => {
    const setup = setupWith({ shaded: ['london', NY_CASH.id], analytics: NY_CASH.id });
    const s = paneSessions(bars, setup, sessionAnalytics);
    expect(s.note).toBeNull();
    expect(s.summary).toMatchObject({ name: 'NY cash', sessions: 3 });
    expect(s.scene.shading.filter((w) => w.label === 'NY cash')).toHaveLength(3);
    expect(s.scene.shading.filter((w) => w.label === 'London')).toHaveLength(3);
    expect(s.lines.map((l) => l.name)).toEqual(['Session VWAP', '+1σ', '−1σ', '+2σ', '−2σ', '+3σ', '−3σ']);

    const vwap = s.lines[0]?.values ?? [];
    const open = bars.findIndex((b) => b.ts_open === MON + 13.5 * 3_600_000);
    const first = bars[open] as NormalizedBar;
    expect(vwap[open - 1]).toBeNaN();
    expect(vwap[open]).toBeCloseTo((first.high + first.low + first.close) / 3, 10);
    // VWAP over the session's first two bars, on hlc3.
    const second = bars[open + 1] as NormalizedBar;
    const tp = (b: NormalizedBar) => (b.high + b.low + b.close) / 3;
    expect(vwap[open + 1]).toBeCloseTo((tp(first) * first.volume + tp(second) * second.volume) / (first.volume + second.volume), 10);
    const close = bars.findIndex((b) => b.ts_open === MON + 20 * 3_600_000);
    expect(vwap[close]).toBeNaN();

    // The initial balance is the range of the session's first hour (12 five-minute bars).
    const ibBars = bars.slice(open, open + 12);
    expect(s.scene.ib[0]).toMatchObject({
      start: MON + 13.5 * 3_600_000,
      ibEnd: MON + 14.5 * 3_600_000,
      high: Math.max(...ibBars.map((b) => b.high)),
      low: Math.min(...ibBars.map((b) => b.low)),
    });
    expect(s.scene.profiles).toHaveLength(3);
    const profile = s.scene.profiles[0];
    expect(profile?.rows).toHaveLength(DEFAULT_SETUP.profileRows);
    expect(profile?.pocRow).toBe(profile?.rows.indexOf(Math.max(...(profile?.rows ?? []))));
  });

  it('turns the chosen session events into alerts and markers', () => {
    const setup = setupWith({ analytics: NY_CASH.id, alerts: ['session_open', 'ib_complete'] });
    const s = paneSessions(bars, setup, sessionAnalytics);
    expect(s.alerts.filter((a) => a.kind === 'session_open')).toHaveLength(3);
    expect(s.alerts.filter((a) => a.kind === 'ib_complete')).toHaveLength(3);
    expect(s.alerts.every((a) => a.kind === 'session_open' || a.kind === 'ib_complete')).toBe(true);
    expect(s.markers).toHaveLength(s.alerts.length);
    expect(s.markers.map((m) => m.time)).toEqual([...s.markers.map((m) => m.time)].sort((a, b) => a - b));
    expect(paneSessions(bars, { ...setup, showMarkers: false }, sessionAnalytics).markers).toHaveLength(0);
  });

  it('caches per bars and setup, and computes analytics once the core is there', () => {
    const setup = setupWith({ analytics: NY_CASH.id });
    const before = paneSessions(bars, setup, null);
    expect(before.lines).toHaveLength(0);
    expect(paneSessions(bars, setup, null)).toBe(before);
    const after = paneSessions(bars, setup, sessionAnalytics);
    expect(after.lines.length).toBeGreaterThan(0);
    expect(paneSessions(bars, setup, sessionAnalytics)).toBe(after);
  });

  it('leaves daily bars and empty setups alone', () => {
    const daily = bars.slice(0, 3).map((b, i) => ({ ...b, timeframe: '1d', ts_open: MON + i * 86_400_000 }));
    expect(paneSessions(daily, setupWith({ analytics: NY_CASH.id }), sessionAnalytics).note).toMatch(/intraday/);
    expect(paneSessions(daily, DEFAULT_SETUP, sessionAnalytics)).toBe(NO_PANE_SESSIONS);
    expect(paneSessions([], DEFAULT_SETUP, sessionAnalytics)).toBe(NO_PANE_SESSIONS);
  });

  it('marks crosses up below the bar and crosses down above it', () => {
    const [up] = sessionAlerts([{ bar: 1, ts_ms: 5, session: 0, kind: 'vwap_cross_up', band: null, price: 1 }], ['vwap_cross_up'], 'S');
    const [down] = sessionAlerts([{ bar: 2, ts_ms: 6, session: 0, kind: 'lower_band_cross_down', band: 2, price: 1 }], ['lower_band_cross_down'], 'S');
    expect(alertMarker(up!, '#fff')).toEqual({ time: 5, position: 'belowBar', shape: 'arrowUp', color: PALETTE.up });
    expect(alertMarker(down!, '#fff')).toMatchObject({ position: 'aboveBar', shape: 'arrowDown', text: '2σ↓' });
    expect(down?.text).toBe('S: Crosses below a lower band (2σ) at 1');
    const [big] = sessionAlerts([{ bar: 3, ts_ms: 7, session: 0, kind: 'ib_break_up', band: null, price: 98092.51527759517 }], ['ib_break_up'], 'S');
    expect(big?.text).toBe('S: Breaks above the IB at 98,092.52');
    expect(alertMarker(big!, '#fff').text).toBe('IB↑');
  });
});

describe('AlertTracker', () => {
  const alert = (time: number) => ({ key: `${time}:vwap_cross_up:`, time, kind: 'vwap_cross_up' as const, price: 1, band: null, text: `cross ${time}` });

  it('treats the first look as history and fires only events that appear later', () => {
    const tracker = new AlertTracker();
    expect(tracker.update('p0', 'BTC 5m replay', [alert(1), alert(2)], 100)).toEqual([]);
    expect(tracker.update('p0', 'BTC 5m replay', [alert(1), alert(2)], 101)).toEqual([]);
    const fired = tracker.update('p0', 'BTC 5m replay', [alert(1), alert(2), alert(3)], 102);
    expect(fired.map((a) => [a.time, a.pane, a.series, a.firedAt])).toEqual([[3, 'p0', 'BTC 5m replay', 102]]);
    // Another pane or series starts with its own history.
    expect(tracker.update('p1', 'BTC 5m replay', [alert(1), alert(2), alert(3), alert(4)], 103)).toEqual([]);
  });

  it('forgets panes no longer shown and starts over on reset', () => {
    const tracker = new AlertTracker();
    tracker.update('p0', 'a', [alert(1)], 0);
    tracker.update('p1', 'b', [alert(1)], 0);
    tracker.retain([['p1', 'b']]);
    expect(tracker.update('p0', 'a', [alert(1), alert(2)], 1)).toEqual([]);
    expect(tracker.update('p1', 'b', [alert(1), alert(2)], 1)).toHaveLength(1);
    tracker.reset();
    expect(tracker.update('p1', 'b', [alert(1), alert(2), alert(3)], 2)).toEqual([]);
  });
});
