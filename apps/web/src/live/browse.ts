/**
 * Searching and showing the venue market lists (`fetchLiveMarkets`) in the market browser:
 * matches ranked exact, then prefix, then substring (dollar volume order kept within each
 * rank), filter groups (quote assets on Binance, perp dexes on Hyperliquid) ordered by how
 * many markets they hold, the index perps' names and futures tickers, and compact number
 * formats.
 */

import type { LiveMarketInfo } from '@quantterminal/sdk/live';

export const ALL_GROUPS = 'all';
/** The group of Hyperliquid's first perp dex, where the crypto perps trade. */
export const MAIN_DEX = 'main';

/**
 * Index perps of Hyperliquid builder dexes under the names traders search for: Trade[XYZ]'s
 * S&P 500 perp (licensed by S&P Dow Jones Indices) and Nasdaq-100 perp. They follow the cash
 * index around the clock, so they are searchable by the E-mini tickers but are not the CME
 * contracts.
 */
export const MARKET_ALIASES: Readonly<Record<string, { title: string; note: string; terms: readonly string[] }>> = {
  'xyz:SP500@hyperliquid': {
    title: 'S&P 500 index perp',
    note: "Trade[XYZ]'s S&P 500 perp, licensed by S&P Dow Jones Indices. It follows the cash index around the clock and is separate from the CME ES contract.",
    terms: ['ES', 'MES', 'SPX', 'SPY', 'SP500', 'S&P 500', 'US500'],
  },
  'xyz:XYZ100@hyperliquid': {
    title: 'Nasdaq-100 index perp',
    note: "Trade[XYZ]'s Nasdaq-100 perp. It follows the cash index around the clock and is separate from the CME NQ contract.",
    terms: ['NQ', 'MNQ', 'NDX', 'QQQ', 'NASDAQ', 'NASDAQ 100', 'US100'],
  },
};

const squash = (text: string): string => text.trim().toUpperCase().replace(/[\s/:&-]+/g, '');

/** The name and note of a market that has one (`MARKET_ALIASES`), else `null`. */
export function marketTitle(m: Pick<LiveMarketInfo, 'symbol' | 'venue'>): { title: string; note: string } | null {
  const alias = MARKET_ALIASES[`${m.symbol}@${m.venue}`];
  return alias === undefined ? null : { title: alias.title, note: alias.note };
}

function rank(m: LiveMarketInfo, q: string): number | null {
  const symbol = squash(m.symbol);
  const base = m.base.toUpperCase();
  const terms = MARKET_ALIASES[`${m.symbol}@${m.venue}`]?.terms.map(squash) ?? [];
  if (symbol === q || base === q || terms.includes(q)) return 0;
  if (symbol.startsWith(q) || terms.some((t) => t.startsWith(q))) return 1;
  if (base.startsWith(q)) return 2;
  if (symbol.includes(q)) return 3;
  return null;
}

/** The filter group of a market: its quote asset on Binance, its perp dex on Hyperliquid. */
export function groupOf(m: Pick<LiveMarketInfo, 'venue' | 'quote' | 'dex'>): string {
  return m.venue === 'hyperliquid' ? (m.dex ?? MAIN_DEX) : m.quote;
}

/** Markets of `group` (or all) matching `query`, best matches first; input order (volume) within a rank. */
export function filterMarkets(markets: readonly LiveMarketInfo[], query: string, group: string = ALL_GROUPS): LiveMarketInfo[] {
  const q = squash(query);
  const scoped = group === ALL_GROUPS ? markets : markets.filter((m) => groupOf(m) === group);
  if (q === '') return [...scoped];
  const ranked: { m: LiveMarketInfo; r: number; i: number }[] = [];
  scoped.forEach((m, i) => {
    const r = rank(m, q);
    if (r !== null) ranked.push({ m, r, i });
  });
  return ranked.sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.m);
}

/** Filter groups with their market counts, most used first. */
export function groupsOf(markets: readonly LiveMarketInfo[]): { group: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const m of markets) counts.set(groupOf(m), (counts.get(groupOf(m)) ?? 0) + 1);
  return [...counts.entries()].map(([group, count]) => ({ group, count })).sort((a, b) => b.count - a.count || (a.group < b.group ? -1 : 1));
}

/**
 * The listed symbol a typed one means: as typed when the list has it, else the one listed
 * symbol equal to it ignoring case (`xyz:sp500` → `xyz:SP500`, `kpepe` → `kPEPE`).
 */
export function listedSymbol(typed: string, listed: readonly string[] | null): string {
  if (listed === null || listed.includes(typed)) return typed;
  const upper = typed.toUpperCase();
  const same = listed.filter((s) => s.toUpperCase() === upper);
  return same.length === 1 ? (same[0] as string) : typed;
}

/** A price with about six significant digits, never in exponent form. */
export function formatPrice(price: number | null): string {
  if (price === null) return '—';
  const abs = Math.abs(price);
  if (abs >= 1_000) return price.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (abs >= 1) return price.toLocaleString('en-US', { maximumFractionDigits: 4 });
  if (abs === 0) return '0';
  const decimals = Math.min(12, Math.max(0, 5 - Math.floor(Math.log10(abs))));
  return price.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '');
}

/** `$1.23B`, `$456.7M`, `$12.3K`, `$950`. */
export function formatUsd(value: number | null): string {
  if (value === null) return '—';
  const abs = Math.abs(value);
  const units: [number, string][] = [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (const [size, suffix] of units) {
    if (abs >= size) return `$${(value / size).toFixed(abs / size >= 100 ? 0 : abs / size >= 10 ? 1 : 2)}${suffix}`;
  }
  return `$${value.toFixed(0)}`;
}

/** `+1.23%`, `−0.50%`, `0.00%`. */
export function formatPct(value: number | null, digits = 2): string {
  if (value === null) return '—';
  const fixed = Math.abs(value).toFixed(digits);
  if (Number(fixed) === 0) return `${(0).toFixed(digits)}%`;
  return `${value > 0 ? '+' : '−'}${fixed}%`;
}
