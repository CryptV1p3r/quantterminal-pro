/** Imports a market data file into the lake: the SDK's Parquet/CSV tables, or a raw iShares holdings CSV. */

import { parseISharesHoldings, type MarketStore, type MarketTable } from '@quantterminal/sdk';

export const TABLE_LABELS: Record<MarketTable, string> = {
  market_snapshot: 'snapshot',
  fundamentals: 'fundamentals',
  macro_events: 'calendar',
};

const MARKET_HEADER = /(^|,)"?(universe|metric|event_id)"?(,|$)/;

export async function importMarketFile(store: MarketStore, name: string, bytes: Uint8Array): Promise<{ table: MarketTable; message: string }> {
  if (/\.csv$/i.test(name)) {
    const text = new TextDecoder().decode(bytes);
    const header = text.replace(/^﻿/, '').split(/\r?\n/, 1)[0] ?? '';
    if (!MARKET_HEADER.test(header) && /^Ticker,/m.test(text)) {
      const written = await store.upsert('market_snapshot', parseISharesHoldings(text));
      return { table: 'market_snapshot', message: `Imported ${written} holdings from ${name}` };
    }
  }
  const { table, rows } = await store.importFile(name, bytes);
  return { table, message: `Imported ${rows} ${TABLE_LABELS[table]} rows from ${name}` };
}
