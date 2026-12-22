/** The price alerts of this browser, and the watch that checks them against what the page streams or loads. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { priceFormatter } from '../chart/priceFormat.ts';
import type { QuoteSource } from '../shell/quotes.ts';
import { chime } from './chime.ts';
import { MAX_ALERTS, STORAGE_KEY, alertText, fired, fires, isExpired, readAlerts, seenOf, type PriceAlert, type Seen } from './priceAlerts.ts';

function load(): PriceAlert[] {
  try {
    return readAlerts(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
}

export type NewAlert = Pick<PriceAlert, 'instrument' | 'condition' | 'price' | 'price2' | 'percent' | 'message' | 'once' | 'sound' | 'expiresAt'>;

export interface PriceAlerts {
  alerts: readonly PriceAlert[];
  add: (alert: NewAlert) => void;
  update: (id: string, change: Partial<Omit<PriceAlert, 'id'>>) => void;
  remove: (id: string) => void;
}

/** Decimals a level is written with: as many as it has, two at least. */
export const decimalsOf = (price: number): number => Math.min(8, Math.max(2, (String(price).split('.')[1] ?? '').length));
/** How the prices of an alert are written. */
export const formatFor = ({ price, price2 }: Pick<PriceAlert, 'price' | 'price2'>): ((value: number) => string) => priceFormatter(Math.max(decimalsOf(price), decimalsOf(price2 ?? price)));

/** A notice from the browser when the user allowed them; the page shows its own either way. */
export function notify(title: string, text: string): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    new Notification(title, { body: text, icon: '/icons/icon-192.png' });
  } catch {
    // Chrome on Android only allows notifications from the service worker: the page's own notice stands.
  }
}

/** Browsers fire a longer timer at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** The list of alerts, kept in local storage. */
export function usePriceAlerts(): PriceAlerts {
  const [alerts, setAlerts] = useState(load);
  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(alerts));
    } catch {
      // Storage unavailable: alerts last for this page.
    }
  }, [alerts]);
  // An alert whose time is up stops, also while nobody touches the page.
  const ends = alerts.reduce((soonest, a) => (a.active && a.expiresAt !== null ? Math.min(soonest, a.expiresAt) : soonest), Number.POSITIVE_INFINITY);
  useEffect(() => {
    if (ends === Number.POSITIVE_INFINITY) return undefined;
    let timer = 0;
    const wait = () => {
      const left = ends - Date.now();
      if (left <= 0) setAlerts((list) => list.map((a) => (a.active && isExpired(a, Date.now()) ? { ...a, active: false } : a)));
      else timer = window.setTimeout(wait, Math.min(left, LONGEST_TIMER_MS));
    };
    wait();
    return () => window.clearTimeout(timer);
  }, [ends]);
  const add = useCallback((alert: NewAlert) => {
    setAlerts((list) => [{ ...alert, id: crypto.randomUUID(), active: true, createdAt: Date.now(), firedAt: null, firedPrice: null, fires: 0 }, ...list].slice(0, MAX_ALERTS));
  }, []);
  const update = useCallback((id: string, change: Partial<Omit<PriceAlert, 'id'>>) => setAlerts((list) => list.map((a) => (a.id === id ? { ...a, ...change } : a))), []);
  const remove = useCallback((id: string) => setAlerts((list) => list.filter((a) => a.id !== id)), []);
  return useMemo(() => ({ alerts, add, update, remove }), [alerts, add, update, remove]);
}

/** What an alert asks; when it changes, what was seen before no longer counts. */
const question = (a: PriceAlert): string => JSON.stringify([a.instrument, a.condition, a.price, a.price2, a.percent, a.active]);

/**
 * Checks the active alerts of `book`. `quotes` says where an instrument's newest bar comes from:
 * live markets are checked on every update, stored series when their bars change. `onFire` shows
 * the notice.
 */
export function useAlertWatch(book: PriceAlerts, quotes: QuoteSource, onFire: (alert: PriceAlert, text: string) => void): void {
  const { alerts, update } = book;
  const latest = useRef(alerts);
  latest.current = alerts;
  /** The last look at each market, by alert: an alert watches from the moment it is made. */
  const seen = useRef(new Map<string, { asked: string; look: Seen }>());
  /** Alerts that fired and whose new state React has not rendered yet. */
  const settling = useRef(new Map<string, PriceAlert>());
  const report = useRef(onFire);
  report.current = onFire;
  useEffect(() => {
    settling.current.clear();
    const kept = new Set(alerts.map((a) => a.id));
    for (const id of seen.current.keys()) if (!kept.has(id)) seen.current.delete(id);
  }, [alerts]);

  const check = useCallback(
    (instrument: string, now: Seen) => {
      for (const shown of latest.current) {
        const alert = settling.current.get(shown.id) ?? shown;
        if (!alert.active || alert.instrument !== instrument || isExpired(alert, Date.now())) continue;
        const asked = question(alert);
        const before = seen.current.get(alert.id);
        seen.current.set(alert.id, { asked, look: now });
        if (!fires(alert, before?.asked === asked ? before.look : null, now)) continue;
        const next = fired(alert, Date.now(), now.price);
        settling.current.set(alert.id, next);
        update(alert.id, { firedAt: next.firedAt, firedPrice: next.firedPrice, fires: next.fires, active: next.active, price: next.price });
        const text = alertText(alert, formatFor(alert));
        report.current(alert, text);
        notify('Price alert', text);
        if (alert.sound) chime();
      }
    },
    [update],
  );

  // A new or changed alert looks at its market at once, not at the next tick.
  const watched = useMemo(() => JSON.stringify(alerts.filter((a) => a.active).map((a) => [a.instrument, question(a)])), [alerts]);
  useEffect(() => {
    const instruments = new Set((JSON.parse(watched) as [string][]).map(([instrument]) => instrument));
    const stops = [...instruments].flatMap((instrument) => {
      const key = quotes.liveKeyOf(instrument);
      const look = () => {
        const bar = key === null ? quotes.barsOf(instrument)?.at(-1) : quotes.tap.latest(key);
        if (bar != null) check(instrument, seenOf(bar, `${instrument} ${bar.timeframe}`));
      };
      look();
      return key === null ? [] : [quotes.tap.subscribe(key, look)];
    });
    return () => {
      for (const stop of stops) stop();
    };
  }, [watched, quotes, check]);
}
