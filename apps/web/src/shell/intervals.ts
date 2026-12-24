/** Intervals the user starred for the toolbar, and those added by hand, kept in this browser. */

import { useEffect, useMemo, useState } from 'react';

import { isValidTimeframe } from '@quantterminal/sdk';

import { byDuration } from '../workspace/barSpan.ts';

const KEY = 'qt.shell.intervals';
/** Starred until the user picks their own. */
const FIRST_FAVORITES = ['1m', '5m', '15m', '1h', '4h', '1d'];
/** Starred intervals beyond this do not fit the toolbar: one has to go before another can come. */
export const MAX_FAVORITES = 8;

interface Stored {
  favorites: string[];
  custom: string[];
}

export function readIntervals(raw: string | null): Stored {
  const list = (x: unknown): string[] => (Array.isArray(x) ? [...new Set(x.filter((v): v is string => typeof v === 'string' && isValidTimeframe(v)))].sort(byDuration) : []);
  if (raw === null) return { favorites: FIRST_FAVORITES, custom: [] };
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    return { favorites: list(v.favorites).slice(0, MAX_FAVORITES), custom: list(v.custom).slice(0, 24) };
  } catch {
    return { favorites: [], custom: [] };
  }
}

export interface IntervalBook extends Readonly<Stored> {
  star: (tf: string, on: boolean) => void;
  add: (tf: string) => void;
  remove: (tf: string) => void;
}

export function useIntervals(): IntervalBook {
  const [stored, setStored] = useState<Stored>(() => {
    try {
      return readIntervals(window.localStorage.getItem(KEY));
    } catch {
      return readIntervals(null);
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(stored));
    } catch {
      // Storage unavailable: the choice lasts for this page.
    }
  }, [stored]);
  return useMemo(
    () => ({
      ...stored,
      star: (tf, on) => setStored((s) => (on && s.favorites.length >= MAX_FAVORITES ? s : { ...s, favorites: on ? [...new Set([...s.favorites, tf])].sort(byDuration) : s.favorites.filter((x) => x !== tf) })),
      add: (tf) => setStored((s) => ({ ...s, custom: [...new Set([...s.custom, tf])].sort(byDuration) })),
      remove: (tf) => setStored((s) => ({ favorites: s.favorites.filter((x) => x !== tf), custom: s.custom.filter((x) => x !== tf) })),
    }),
    [stored],
  );
}
