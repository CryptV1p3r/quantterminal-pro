/**
 * Keeps the coins' market caps in the lake, where the screener reads them: `coins with market cap
 * above $1B` works offline once the crypto map has been opened.
 */

import type { MarketQuote, MarketStore, SnapshotRow } from '@quantterminal/sdk';

const KEEP_EVERY_MS = 12 * 3_600_000;

/** One row per ticker, the larger of two coins that share one, in the form `parseCoinGeckoMarkets` gives. */
export function coinSnapshot(quotes: readonly MarketQuote[], at: number): SnapshotRow[] {
  const rows = new Map<string, SnapshotRow>();
  for (const q of quotes) {
    if (q.marketCap === null || q.marketCap <= 0 || (rows.get(q.symbol)?.weight ?? 0) >= q.marketCap) continue;
    rows.set(q.symbol, {
      universe: 'crypto',
      symbol: q.symbol,
      name: q.name,
      sector: 'Crypto',
      industry: null,
      weight: q.marketCap,
      price: q.price,
      change_pct: q.change['24h'],
      volume: q.volume,
      as_of: at,
      source: 'coingecko',
    });
  }
  return [...rows.values()];
}

/** Writes a snapshot unless the lake has one of the last twelve hours; `true` when it wrote. */
export async function keepCoins(store: Pick<MarketStore, 'universes' | 'upsert'>, quotes: readonly MarketQuote[], at: number): Promise<boolean> {
  const last = (await store.universes()).find((u) => u.universe === 'crypto');
  if (last !== undefined && at - last.as_of < KEEP_EVERY_MS) return false;
  return (await store.upsert('market_snapshot', coinSnapshot(quotes, at))) > 0;
}
