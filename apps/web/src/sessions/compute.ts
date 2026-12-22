/**
 * What the session setup puts on one chart pane: the shaded windows of the chosen templates, and
 * for the analytics session its VWAP with σ bands, initial balance ranges, volume profiles and
 * the events that raise alerts. Analytics run in the Rust core (WASM) over the pane's bars and
 * the session's UTC windows; results are cached per bar array and setup, so panes that show
 * the same bars share the work and an unchanged pane keeps the same arrays.
 */

import type { SessionAnalytics, SessionConfig, SessionWindow } from '@quantterminal/quant-wasm';
import { templateWindows, timeframeDurationMs, type NormalizedBar } from '@quantterminal/sdk';

import type { ChartMarker } from '../chart/ChartPane.tsx';
import {
  EMPTY_SCENE,
  allTemplates,
  analyticsConfig,
  analyticsOverlay,
  sessionAlerts,
  sessionBars,
  shadingFor,
  type OverlayLine,
  type SessionAlert,
  type SessionScene,
  type SessionSetup,
} from './model.ts';
import { PALETTE } from '../ui/palette.ts';

/** The core's session analytics (WASM `sessionAnalytics`). */
export type AnalyticsFn = (
  bars: ReturnType<typeof sessionBars>,
  windows: readonly SessionWindow[],
  config?: Partial<SessionConfig>,
) => SessionAnalytics;

export interface PaneSessions {
  scene: SessionScene;
  lines: readonly OverlayLine[];
  /** Alert events found on the pane's bars, oldest first. */
  alerts: readonly SessionAlert[];
  markers: readonly ChartMarker[];
  /** Summary of the analytics session over the bars (`null` without analytics). */
  summary: { name: string; sessions: number; lastVwap: number | null; lastIb: [number, number] | null } | null;
  /** Why the pane shows no sessions (daily bars), or why the analytics failed. */
  note: string | null;
}

export const NO_PANE_SESSIONS: PaneSessions = { scene: EMPTY_SCENE, lines: [], alerts: [], markers: [], summary: null, note: null };

const DAY_MS = 86_400_000;
/** Per bar array and setup: without the core (index 0) and with it (index 1). */
const cache = new WeakMap<readonly NormalizedBar[], WeakMap<SessionSetup, [PaneSessions | undefined, PaneSessions | undefined]>>();

const UP_KINDS = new Set(['vwap_cross_up', 'upper_band_cross_up', 'ib_break_up', 'ib_complete', 'session_open']);
const SHORT: Record<SessionAlert['kind'], string> = {
  session_open: 'Open',
  session_close: 'Close',
  vwap_cross_up: 'VWAP↑',
  vwap_cross_down: 'VWAP↓',
  upper_band_cross_up: 'σ↑',
  lower_band_cross_down: 'σ↓',
  ib_complete: 'IB',
  ib_break_up: 'IB↑',
  ib_break_down: 'IB↓',
};

/** Kinds frequent enough that a label on each would bury the candles: they get the arrow only. */
const UNLABELLED = new Set<SessionAlert['kind']>(['vwap_cross_up', 'vwap_cross_down', 'session_open', 'session_close', 'ib_complete']);

/** A chart marker for an alert event. */
export function alertMarker(alert: SessionAlert, color: string): ChartMarker {
  const up = UP_KINDS.has(alert.kind);
  const neutral = alert.kind === 'session_open' || alert.kind === 'session_close' || alert.kind === 'ib_complete';
  const marker: ChartMarker = {
    time: alert.time,
    position: up ? 'belowBar' : 'aboveBar',
    shape: neutral ? 'circle' : up ? 'arrowUp' : 'arrowDown',
    color: neutral ? color : up ? PALETTE.up : PALETTE.down,
  };
  return UNLABELLED.has(alert.kind) ? marker : { ...marker, text: alert.band === null ? SHORT[alert.kind] : `${alert.band}${SHORT[alert.kind]}` };
}

/** Sessions of one pane; `analytics` is `null` until the core has loaded. */
export function paneSessions(bars: readonly NormalizedBar[], setup: SessionSetup, analytics: AnalyticsFn | null): PaneSessions {
  const first = bars[0];
  const last = bars[bars.length - 1];
  if (first === undefined || last === undefined) return NO_PANE_SESSIONS;
  const step = timeframeDurationMs(first.timeframe);
  if (step === undefined || step >= DAY_MS) {
    return setup.shaded.length > 0 || setup.analytics !== null ? { ...NO_PANE_SESSIONS, note: 'Sessions apply to intraday bars.' } : NO_PANE_SESSIONS;
  }
  let perSetup = cache.get(bars);
  if (perSetup === undefined) {
    perSetup = new WeakMap();
    cache.set(bars, perSetup);
  }
  const slot = analytics === null ? 0 : 1;
  let slots = perSetup.get(setup);
  if (slots === undefined) {
    slots = [undefined, undefined];
    perSetup.set(setup, slots);
  }
  const known = slots[slot];
  if (known !== undefined) return known;

  const start = first.ts_open;
  const end = last.ts_open + step;
  const templates = allTemplates(setup);
  const shading = shadingFor(
    templates.filter((t) => setup.shaded.includes(t.id)),
    start,
    end,
  );
  let out: PaneSessions = { ...NO_PANE_SESSIONS, scene: { ...EMPTY_SCENE, shading } };
  const chosen = templates.find((t) => t.id === setup.analytics);
  if (chosen !== undefined && analytics !== null) {
    try {
      // Windows from a day before the first bar, so a session open when the data starts counts.
      const windows = templateWindows(chosen, start - DAY_MS, end).map((w) => ({ start_ms: w.start_ms, end_ms: w.end_ms }));
      const a = analytics(sessionBars(bars), windows, analyticsConfig(setup));
      const overlay = analyticsOverlay(a, setup, chosen.color);
      const alerts = sessionAlerts(a.events, setup.alerts, chosen.name);
      const lastSession = [...a.sessions].reverse().find((s) => s.first_bar !== null);
      out = {
        scene: { shading, profiles: overlay.profiles, ib: overlay.ib },
        lines: overlay.lines,
        alerts,
        markers: setup.showMarkers ? alerts.map((x) => alertMarker(x, chosen.color)) : [],
        summary: {
          name: chosen.name,
          sessions: a.sessions.filter((s) => s.first_bar !== null).length,
          lastVwap: lastSession?.vwap ?? null,
          lastIb: lastSession === undefined || lastSession.ib_high === null || lastSession.ib_low === null ? null : [lastSession.ib_low, lastSession.ib_high],
        },
        note: null,
      };
    } catch (error) {
      out = { ...out, note: error instanceof Error ? error.message : String(error) };
    }
  }
  slots[slot] = out;
  return out;
}

/** A session alert that fired while the pane's data advanced (replay, or new bars). */
export interface FiredAlert extends SessionAlert {
  /** Pane the alert fired on, and the series it shows. */
  pane: string;
  series: string;
  firedAt: number;
}

/**
 * Tracks which alert events each pane's data has already shown. The first look at a data key
 * records its events as history; events that appear later on the same key (a replay stepping
 * forward, bars appended) fire once. A data key that goes away and comes back starts over.
 */
export class AlertTracker {
  private readonly seen = new Map<string, Set<string>>();

  /** New alerts among `alerts` for the pane showing `dataKey`. */
  update(pane: string, dataKey: string, alerts: readonly SessionAlert[], now: number): FiredAlert[] {
    const key = `${pane}\u0000${dataKey}`;
    const known = this.seen.get(key);
    if (known === undefined) {
      this.seen.set(key, new Set(alerts.map((a) => a.key)));
      return [];
    }
    const fired: FiredAlert[] = [];
    for (const a of alerts) {
      if (known.has(a.key)) continue;
      known.add(a.key);
      fired.push({ ...a, pane, series: dataKey, firedAt: now });
    }
    return fired;
  }

  /** Forgets panes and data keys no longer shown. */
  retain(live: ReadonlyArray<readonly [string, string]>): void {
    const keep = new Set(live.map(([pane, dataKey]) => `${pane}\u0000${dataKey}`));
    for (const key of this.seen.keys()) if (!keep.has(key)) this.seen.delete(key);
  }

  /** Starts over (the setup changed: what counted as history no longer applies). */
  reset(): void {
    this.seen.clear();
  }
}
