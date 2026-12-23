/**
 * The full market list of a live venue (`fetchLiveMarkets`), fetched while `wanted` (Live on,
 * or the market browser open) and again every five minutes as long as the page is visible: the
 * watchlist takes its figures for markets that are not streamed from it. The last list is kept in
 * local storage, so the picker still offers every market offline or before the first answer.
 */

import { fetchLiveMarkets, type LiveMarketInfo, type LiveVenue, type UnavailableDex } from '@quantterminal/sdk/live';
import { useCallback, useEffect, useState } from 'react';

export const MARKET_LIST_TTL_MS = 5 * 60_000;
/** How often a visible page looks whether its list has grown old, and tries again after a failure. */
const CHECK_MS = 60_000;
// v2: rows carry their perp dex, and the Hyperliquid list covers every perp dex.
const STORAGE_KEY = (venue: LiveVenue) => `qt.live.markets.v2.${venue}`;

interface Cached {
  fetchedMs: number;
  markets: LiveMarketInfo[];
  /** Hyperliquid builder dexes the last list could not read. */
  unavailable: UnavailableDex[];
}

const memory = new Map<LiveVenue, Cached>();
const inflight = new Map<LiveVenue, Promise<Cached>>();
const listeners = new Set<() => void>();

function stored(venue: LiveVenue): Cached | null {
  const hit = memory.get(venue);
  if (hit !== undefined) return hit;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY(venue));
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<Cached>;
    if (typeof parsed.fetchedMs !== 'number' || !Array.isArray(parsed.markets)) return null;
    const unavailable = Array.isArray(parsed.unavailable) ? parsed.unavailable.filter((u) => typeof u?.dex === 'string' && typeof u?.reason === 'string') : [];
    const cached = { fetchedMs: parsed.fetchedMs, markets: parsed.markets.filter((m) => m.venue === venue), unavailable };
    memory.set(venue, cached);
    return cached;
  } catch {
    return null;
  }
}

function load(venue: LiveVenue): Promise<Cached> {
  const running = inflight.get(venue);
  if (running !== undefined) return running;
  const next = fetchLiveMarkets(venue)
    .then(({ markets, unavailable }) => {
      const cached = { fetchedMs: Date.now(), markets, unavailable };
      memory.set(venue, cached);
      try {
        window.localStorage.setItem(STORAGE_KEY(venue), JSON.stringify(cached));
      } catch {
        // Storage full or unavailable: the list lasts for this page only.
      }
      for (const listener of listeners) listener();
      return cached;
    })
    .finally(() => inflight.delete(venue));
  inflight.set(venue, next);
  return next;
}

/** Why a list did not come; `fetch` rejects with a `TypeError`, worded by the browser, when it reaches nobody. */
function reasonOf(venue: LiveVenue, error: unknown): string {
  if (error instanceof TypeError) return `${venue === 'binance' ? 'Binance' : 'Hyperliquid'} could not be reached`;
  return error instanceof Error ? error.message : String(error);
}

export interface MarketList {
  /** Every market of the venue, by dollar volume; `null` before the first list. */
  markets: LiveMarketInfo[] | null;
  fetchedMs: number | null;
  /** Hyperliquid builder dexes missing from `markets` because they could not be read. */
  unavailable: UnavailableDex[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export function useMarketList(venue: LiveVenue, wanted: boolean): MarketList {
  const [cached, setCached] = useState<Cached | null>(() => stored(venue));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCached(stored(venue));
    setError(null);
    const listener = () => setCached(stored(venue));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [venue]);

  const fetchNow = useCallback(
    (force: boolean) => {
      const current = stored(venue);
      if (!force && current !== null && Date.now() - current.fetchedMs < MARKET_LIST_TTL_MS) return;
      let live = true;
      setLoading(true);
      load(venue)
        .then(() => live && setError(null))
        .catch((e: unknown) => live && setError(reasonOf(venue, e)))
        .finally(() => live && setLoading(false));
      return () => {
        live = false;
        setLoading(false);
      };
    },
    [venue],
  );

  useEffect(() => {
    if (!wanted) return undefined;
    let forget = fetchNow(false);
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      forget?.();
      forget = fetchNow(false);
    }, CHECK_MS);
    return () => {
      window.clearInterval(timer);
      forget?.();
    };
  }, [wanted, fetchNow]);

  const refresh = useCallback(() => {
    fetchNow(true);
  }, [fetchNow]);

  return { markets: cached?.markets ?? null, fetchedMs: cached?.fetchedMs ?? null, unavailable: cached?.unavailable ?? [], loading, error, refresh };
}
