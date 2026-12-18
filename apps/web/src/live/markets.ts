/**
 * Live venues, their default markets, the watchlist of favourites and the saved live settings
 * (venue, symbol, timeframe, on/off), kept in local storage.
 */

import { liveIntervals, type LiveVenue } from '@quantterminal/sdk/live';

export const VENUE_LABELS: Record<LiveVenue, string> = { binance: 'Binance spot', hyperliquid: 'Hyperliquid perps' };

export const DEFAULT_MARKETS: Record<LiveVenue, readonly string[]> = {
  binance: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT'],
  hyperliquid: ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE', 'AVAX', 'LINK'],
};

export interface LiveSettings {
  enabled: boolean;
  venue: LiveVenue;
  symbol: string;
  timeframe: string;
  /** `symbol@venue`, in the order they were starred. */
  favorites: string[];
}

export const SETTINGS_KEY = 'qt.live.settings';

export const DEFAULT_SETTINGS: LiveSettings = { enabled: false, venue: 'binance', symbol: 'BTCUSDT', timeframe: '1m', favorites: ['BTCUSDT@binance', 'ETHUSDT@binance', 'BTC@hyperliquid'] };

const isVenue = (v: unknown): v is LiveVenue => v === 'binance' || v === 'hyperliquid';

/** A symbol as the venue names it, or `null`: Binance pairs are upper case; Hyperliquid coins keep their case (`kPEPE`). */
export function normalizeSymbol(venue: LiveVenue, text: string): string | null {
  const s = text.trim();
  if (venue === 'binance') {
    const upper = s.toUpperCase();
    return /^[A-Z0-9]{2,20}$/.test(upper) ? upper : null;
  }
  return /^[A-Za-z0-9]{1,20}$/.test(s) ? s : null;
}

/** `{venue, symbol}` of a workspace instrument on a live venue (`BTCUSDT@binance`). */
export function liveMarketOf(instrument: string | null | undefined): { venue: LiveVenue; symbol: string } | null {
  if (instrument === null || instrument === undefined) return null;
  const at = instrument.lastIndexOf('@');
  if (at <= 0) return null;
  const venue = instrument.slice(at + 1);
  const symbol = instrument.slice(0, at);
  return isVenue(venue) && normalizeSymbol(venue, symbol) === symbol ? { venue, symbol } : null;
}

export function readSettings(raw: string | null): LiveSettings {
  if (raw === null) return DEFAULT_SETTINGS;
  try {
    const parsed = JSON.parse(raw) as Partial<LiveSettings>;
    const venue = isVenue(parsed.venue) ? parsed.venue : DEFAULT_SETTINGS.venue;
    const symbol = typeof parsed.symbol === 'string' ? (normalizeSymbol(venue, parsed.symbol) ?? DEFAULT_MARKETS[venue][0] ?? 'BTCUSDT') : DEFAULT_SETTINGS.symbol;
    const timeframe = typeof parsed.timeframe === 'string' && liveIntervals(venue).includes(parsed.timeframe) ? parsed.timeframe : '1m';
    const favorites = Array.isArray(parsed.favorites) ? parsed.favorites.filter((f): f is string => typeof f === 'string' && liveMarketOf(f) !== null) : DEFAULT_SETTINGS.favorites;
    return { enabled: parsed.enabled === true, venue, symbol, timeframe, favorites };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function loadSettings(): LiveSettings {
  try {
    return readSettings(window.localStorage.getItem(SETTINGS_KEY));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: LiveSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage unavailable: the settings last for this page only.
  }
}

export function toggleFavorite(settings: LiveSettings, market: string): LiveSettings {
  const has = settings.favorites.includes(market);
  return { ...settings, favorites: has ? settings.favorites.filter((f) => f !== market) : [...settings.favorites, market] };
}
