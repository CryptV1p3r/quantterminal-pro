import { screenerCompile } from '@quantterminal/quant-wasm';
import { runScreen, type LakeEngine } from '@quantterminal/sdk';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  ALERTS_KEY,
  MAX_ALERTS,
  NEW_STATE,
  dueAlerts,
  newAlert,
  readAlerts,
  recordScan,
  type AlertState,
  type AlertTrigger,
  type LocalAlert,
  type LocalAlertEvent,
  type ScanOutcome,
  type ScreenOptions,
} from './alerts.ts';

const TICK_MS = 1000;
const KEEP_EVENTS = 200;

function loadAlerts(): LocalAlert[] {
  try {
    return readAlerts(window.localStorage.getItem(ALERTS_KEY));
  } catch {
    return [];
  }
}

export interface ScreenerAlerts {
  alerts: readonly LocalAlert[];
  states: ReadonlyMap<string, AlertState>;
  /** Newest first. */
  events: readonly LocalAlertEvent[];
  running: string | null;
  create: (fields: { name?: string; query: string; options: ScreenOptions; trigger: AlertTrigger; intervalS: number }) => LocalAlert;
  remove: (id: string) => void;
  setEnabled: (id: string, enabled: boolean) => void;
  /** Scans now, whatever the interval. */
  runNow: (id: string) => void;
  clearEvents: () => void;
}

/**
 * Background screener alerts for the whole workstation: they keep scanning while the screener
 * panel is closed, for as long as the page is open. Definitions (query, options, interval) are
 * kept in local storage; matches and events live in memory. `onEvent` hears every event.
 */
export function useScreenerAlerts(engine: LakeEngine | null, coreReady: boolean, onEvent: (event: LocalAlertEvent) => void): ScreenerAlerts {
  const [alerts, setAlerts] = useState<LocalAlert[]>(loadAlerts);
  const [states, setStates] = useState<ReadonlyMap<string, AlertState>>(new Map());
  const [events, setEvents] = useState<LocalAlertEvent[]>([]);
  const [running, setRunning] = useState<string | null>(null);
  const live = useRef({ alerts, states, busy: false, seq: 0, forced: new Set<string>(), onEvent });
  live.current.alerts = alerts;
  live.current.states = states;
  live.current.onEvent = onEvent;

  useEffect(() => {
    try {
      window.localStorage.setItem(ALERTS_KEY, JSON.stringify(alerts));
    } catch {
      // Storage unavailable: the alerts last for this page only.
    }
  }, [alerts]);

  const scan = useCallback(
    async (alert: LocalAlert, lake: LakeEngine): Promise<ScanOutcome> => {
      try {
        const plan = screenerCompile(alert.query, alert.options);
        const run = await runScreen(lake, plan);
        return { rows: run.rows, elapsedMs: run.elapsedMs };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
    [],
  );

  useEffect(() => {
    if (engine === null || !coreReady) return;
    let stopped = false;
    const tick = async () => {
      const ctx = live.current;
      if (ctx.busy) return;
      const now = Date.now();
      const due = new Map(dueAlerts(ctx.alerts, ctx.states, now).map((a) => [a.id, a]));
      for (const id of [...ctx.forced]) {
        const a = ctx.alerts.find((x) => x.id === id);
        if (a === undefined) continue;
        due.set(id, a);
        ctx.forced.delete(id);
      }
      if (due.size === 0) return;
      ctx.busy = true;
      try {
        for (const alert of due.values()) {
          if (stopped) return;
          setRunning(alert.id);
          const outcome = await scan(alert, engine);
          // Deleted or redefined while scanning: its next scan starts afresh.
          const current = live.current.alerts.find((a) => a.id === alert.id);
          if (current === undefined || current.query !== alert.query || JSON.stringify(current.options) !== JSON.stringify(alert.options)) continue;
          const before = live.current.states.get(alert.id) ?? NEW_STATE;
          const { state, event } = recordScan(current, before, outcome, Date.now(), live.current.seq + 1);
          const states = new Map(live.current.states);
          states.set(alert.id, state);
          live.current.states = states;
          setStates(states);
          if (event !== null) {
            live.current.seq = event.seq;
            setEvents((list) => [event, ...list].slice(0, KEEP_EVENTS));
            live.current.onEvent(event);
          }
        }
      } finally {
        live.current.busy = false;
        if (!stopped) setRunning(null);
      }
    };
    const timer = window.setInterval(() => void tick(), TICK_MS);
    void tick();
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [engine, coreReady, scan]);

  const create = useCallback((fields: Parameters<ScreenerAlerts['create']>[0]) => {
    if (live.current.alerts.length >= MAX_ALERTS) throw new Error(`at most ${MAX_ALERTS} alerts`);
    const alert = newAlert(fields, crypto.randomUUID(), Date.now());
    setAlerts((list) => [...list, alert]);
    return alert;
  }, []);
  const remove = useCallback((id: string) => {
    live.current.forced.delete(id);
    setAlerts((list) => list.filter((a) => a.id !== id));
    setStates((s) => {
      const next = new Map(s);
      next.delete(id);
      return next;
    });
  }, []);
  const setEnabled = useCallback((id: string, enabled: boolean) => setAlerts((list) => list.map((a) => (a.id === id ? { ...a, enabled } : a))), []);
  const runNow = useCallback((id: string) => live.current.forced.add(id), []);
  const clearEvents = useCallback(() => setEvents([]), []);

  return { alerts, states, events, running, create, remove, setEnabled, runNow, clearEvents };
}
