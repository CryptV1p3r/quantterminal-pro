/** The price alerts of this browser. `useAlertWatch.ts` checks them. */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { priceFormatter } from '../chart/priceFormat.ts';
import { MAX_ALERTS, STORAGE_KEY, isExpired, readAlerts, type PriceAlert } from './priceAlerts.ts';

function load(): PriceAlert[] {
  try {
    return readAlerts(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
}

/** An alert as the dialog gives it: what the watch adds comes later. */
export type NewAlert = Omit<PriceAlert, 'id' | 'active' | 'createdAt' | 'firedAt' | 'firedPrice' | 'fires'>;

export interface PriceAlerts {
  alerts: readonly PriceAlert[];
  add: (alert: NewAlert) => void;
  update: (id: string, change: Partial<Omit<PriceAlert, 'id'>>) => void;
  remove: (id: string) => void;
}

/** Decimals a level is written with: as many as it has, two at least. */
export const decimalsOf = (price: number): number => Math.min(8, Math.max(2, (String(price).split('.')[1] ?? '').length));
/** How the prices of an alert are written. */
export const formatFor = (alert: Pick<PriceAlert, 'price' | 'price2'> & Partial<PriceAlert>): ((value: number) => string) => {
  const more = alert.more ?? [];
  return priceFormatter(Math.max(...[alert, ...more].flatMap(({ price, price2 }) => [decimalsOf(price), decimalsOf(price2 ?? price)])));
};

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
