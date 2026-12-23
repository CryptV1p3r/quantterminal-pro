/** How alerts and filled orders make themselves heard and seen in this browser. It belongs to the device, not to a chart or a layout. */

import { useSyncExternalStore } from 'react';

export interface NoticeSettings {
  /** 0 (silent) to 1. */
  alertVolume: number;
  /** A sound when an order fills. */
  fillSound: boolean;
  fillVolume: number;
  /** Alert messages stay until they are closed. */
  keepAlerts: boolean;
}

export const DEFAULT_NOTICES: NoticeSettings = { alertVolume: 0.5, fillSound: true, fillVolume: 0.5, keepAlerts: false };
export const NOTICES_KEY = 'qt.notices';

/** Stored settings with every value checked. */
export function readNotices(text: string | null): NoticeSettings {
  let v: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text ?? '');
    if (typeof parsed === 'object' && parsed !== null) v = parsed as Record<string, unknown>;
  } catch {
    // Nothing kept, or not by this app: the defaults.
  }
  const d = DEFAULT_NOTICES;
  const volume = (x: unknown, otherwise: number) => (typeof x === 'number' && x >= 0 && x <= 1 ? x : otherwise);
  const flag = (x: unknown, otherwise: boolean) => (typeof x === 'boolean' ? x : otherwise);
  return { alertVolume: volume(v.alertVolume, d.alertVolume), fillSound: flag(v.fillSound, d.fillSound), fillVolume: volume(v.fillVolume, d.fillVolume), keepAlerts: flag(v.keepAlerts, d.keepAlerts) };
}

function load(): NoticeSettings {
  try {
    return readNotices(window.localStorage.getItem(NOTICES_KEY));
  } catch {
    return DEFAULT_NOTICES;
  }
}

let current: NoticeSettings | null = null;
const listeners = new Set<() => void>();

/** The settings as they are now. */
export const notices = (): NoticeSettings => (current ??= load());

export function setNotices(change: Partial<NoticeSettings>): void {
  current = { ...notices(), ...change };
  try {
    window.localStorage.setItem(NOTICES_KEY, JSON.stringify(current));
  } catch {
    // Storage unavailable: the settings last for this page.
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const useNotices = (): NoticeSettings => useSyncExternalStore(subscribe, notices);
