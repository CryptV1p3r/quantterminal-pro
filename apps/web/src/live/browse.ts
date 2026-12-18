/**
 * Searching and showing the venue market lists (`fetchLiveMarkets`) in the market browser:
 * matches ranked exact, then prefix, then substring (dollar volume order kept within each
 * rank), quote filters ordered by how many markets use them, and compact number formats.
 */

import type { LiveMarketInfo } from '@quantterminal/sdk/live';

export const ALL_QUOTES = 'all';

function rank(m: LiveMarketInfo, q: string): number | null {
  const symbol = m.symbol.toUpperCase();
  const base = m.base.toUpperCase();
  if (symbol === q || base === q) return 0;
  if (symbol.startsWith(q)) return 1;
  if (base.startsWith(q)) return 2;
  if (symbol.includes(q)) return 3;
  return null;
}

/** Markets of `quote` (or all) matching `query`, best matches first; input order (volume) within a rank. */
export function filterMarkets(markets: readonly LiveMarketInfo[], query: string, quote: string = ALL_QUOTES): LiveMarketInfo[] {
  const q = query.trim().toUpperCase().replace(/[\s/:-]+/g, '');
  const scoped = quote === ALL_QUOTES ? markets : markets.filter((m) => m.quote === quote);
  if (q === '') return [...scoped];
  const ranked: { m: LiveMarketInfo; r: number; i: number }[] = [];
  scoped.forEach((m, i) => {
    const r = rank(m, q);
    if (r !== null) ranked.push({ m, r, i });
  });
  return ranked.sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.m);
}

/** Quote assets with their market counts, most used first. */
export function quotesOf(markets: readonly LiveMarketInfo[]): { quote: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const m of markets) counts.set(m.quote, (counts.get(m.quote) ?? 0) + 1);
  return [...counts.entries()].map(([quote, count]) => ({ quote, count })).sort((a, b) => b.count - a.count || (a.quote < b.quote ? -1 : 1));
}

/** A price with about six significant digits, never in exponent form. */
export function formatPrice(price: number | null): string {
  if (price === null) return '–';
  const abs = Math.abs(price);
  if (abs >= 1_000) return price.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (abs >= 1) return price.toLocaleString('en-US', { maximumFractionDigits: 4 });
  if (abs === 0) return '0';
  const decimals = Math.min(12, Math.max(0, 5 - Math.floor(Math.log10(abs))));
  return price.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '');
}

/** `$1.23B`, `$456.7M`, `$12.3K`, `$950`. */
export function formatUsd(value: number | null): string {
  if (value === null) return '–';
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
  if (value === null) return '–';
  const fixed = Math.abs(value).toFixed(digits);
  if (Number(fixed) === 0) return `${(0).toFixed(digits)}%`;
  return `${value > 0 ? '+' : '−'}${fixed}%`;
}
