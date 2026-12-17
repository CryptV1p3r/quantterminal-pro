import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MARKET_DATA_DDL,
  MarketDataError,
  MarketStore,
  detectMarketTable,
  isharesHoldingsDate,
  parseCoinGeckoMarkets,
  parseISharesHoldings,
  type LakeEngine,
  type SnapshotRow,
} from '../src/index.ts';
import { nodeEngine } from '../src/lake/node.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const AS_OF = Date.UTC(2026, 11, 8);
const csv = (text: string) => new TextEncoder().encode(text.trim() + '\n');

let engine: LakeEngine;
let store: MarketStore;

beforeEach(async () => {
  engine = await nodeEngine();
  store = await MarketStore.open(engine);
});

afterEach(async () => {
  await engine.close();
});

it('uses the statements of the canonical schema file', () => {
  const canonical = readFileSync(join(ROOT, 'schemas', 'duckdb', '002_market_data.sql'), 'utf8');
  expect(canonical).toContain(MARKET_DATA_DDL.trim());
  const python = readFileSync(join(ROOT, 'packages', 'sdk-python', 'src', 'quantterminal', 'market.py'), 'utf8');
  expect(python).toContain(MARKET_DATA_DDL.trim());
});

describe('imports', () => {
  it('reads CSV times with offsets, Z, naive (UTC) and epoch milliseconds', async () => {
    const result = await store.importFile(
      'calendar.csv',
      csv(`
event_id,ts,country,name,importance,actual,forecast,previous,unit,source
cpi,2026-11-13T13:30:00Z,US,CPI,3,323.8,,323.0,index,fred
nfp,2026-12-05 13:30:00,US,Nonfarm payrolls,3,,,,,fred
ecb,2026-12-17T14:15:00+01:00,EU,ECB rate decision,3,2.0,2.0,2.0,%,manual
ism,${Date.UTC(2026, 11, 1, 15)},US,ISM manufacturing,2,48.2,48.5,48.7,index,manual
`),
    );
    expect(result).toEqual({ table: 'macro_events', rows: 4 });
    const events = await store.macroEvents();
    expect(events.map((e) => [e.event_id, e.ts])).toEqual([
      ['cpi', Date.UTC(2026, 10, 13, 13, 30)],
      ['ism', Date.UTC(2026, 11, 1, 15)],
      ['nfp', Date.UTC(2026, 11, 5, 13, 30)],
      ['ecb', Date.UTC(2026, 11, 17, 13, 15)],
    ]);
    expect(events[0]).toEqual({
      event_id: 'cpi',
      ts: Date.UTC(2026, 10, 13, 13, 30),
      country: 'US',
      name: 'CPI',
      importance: 3,
      actual: 323.8,
      forecast: null,
      previous: 323.0,
      unit: 'index',
      source: 'fred',
    });
    const filtered = await store.macroEvents({ from: Date.UTC(2026, 11, 1), minImportance: 3, countries: ['US'] });
    expect(filtered.map((e) => e.event_id)).toEqual(['nfp']);
    expect(await store.macroCountries()).toEqual(['EU', 'US']);
  });

  it('reads Parquet written by another tool, with zoned timestamps and dates', async () => {
    const path = engine.scratchPath('fundamentals.parquet');
    await engine.query(
      `COPY (SELECT * FROM (VALUES
         ('AAPL', '0000320193', 'revenue', 2024, 'FY', DATE '2024-09-28', 391035000000.0, 'USD', '10-K', DATE '2024-11-01', 'sec'),
         ('AAPL', '0000320193', 'revenue', 2024, 'Q', DATE '2024-03-30', 90753000000.0, 'USD', '10-Q', DATE '2024-05-03', 'sec'),
         ('AAPL', '0000320193', 'eps_diluted', 2024, 'FY', DATE '2024-09-28', 6.08, 'USD/shares', '10-K', DATE '2024-11-01', 'sec')
       ) AS t(symbol, cik, metric, fiscal_year, fiscal_period, period_end, value, unit, form, filed, source))
       TO '${path}' (FORMAT parquet)`,
    );
    const bytes = await engine.readFile(path);
    expect(await store.importFile('AAPL.parquet', bytes)).toEqual({ table: 'fundamentals', rows: 3 });
    expect(await store.fundamentalSymbols()).toEqual(['AAPL']);
    const rows = await store.fundamentals('AAPL');
    expect(rows.map((r) => [r.metric, r.fiscal_period, r.period_end, r.value])).toEqual([
      ['revenue', 'Q', '2024-03-30', 90753000000],
      ['eps_diluted', 'FY', '2024-09-28', 6.08],
      ['revenue', 'FY', '2024-09-28', 391035000000],
    ]);
    expect(rows[0]?.filed).toBe('2024-05-03');
    expect(rows[0]?.fiscal_year).toBe(2024);
  });

  it('rejects files that miss columns, repeat keys or break the table rules', async () => {
    await expect(store.importFile('x.csv', csv('symbol,name\nA,B'))).rejects.toThrow(/match no market table/);
    await expect(
      store.importFile('x.csv', csv('event_id,ts,country,name\na,2026-01-01,US,A'), 'macro_events'),
    ).rejects.toThrow(/missing column\(s\) for macro_events: importance, source/);
    await expect(
      store.importFile('x.csv', csv('event_id,ts,country,name,importance,source\na,2026-01-01,US,A,2,m\na,2026-01-02,US,B,2,m')),
    ).rejects.toThrow(/duplicate key/);
    await expect(
      store.importFile('x.csv', csv('event_id,ts,country,name,importance,source\na,2026-01-01,US,A,5,m')),
    ).rejects.toThrow(MarketDataError);
    await expect(store.importFile('x.json', csv('[]'))).rejects.toThrow(/\.parquet or \.csv/);
    expect(await store.macroEvents()).toEqual([]);
  });

  it('detects the table from the required columns', () => {
    expect(detectMarketTable(new Set(['universe', 'symbol', 'name', 'sector', 'weight', 'as_of', 'source']))).toBe('market_snapshot');
    expect(detectMarketTable(new Set(['symbol']))).toBeNull();
  });
});

describe('snapshots', () => {
  const row = (symbol: string, weight: number, asOf: number, change: number | null): SnapshotRow => ({
    universe: 'crypto',
    symbol,
    name: symbol,
    sector: 'Crypto',
    industry: null,
    weight,
    price: 1,
    change_pct: change,
    volume: null,
    as_of: asOf,
    source: 'test',
  });

  it('upserts rows and serves each universe latest snapshot, largest first', async () => {
    expect(await store.upsert('market_snapshot', [row('BTC', 10, AS_OF - 86_400_000, 0.01), row('ETH', 5, AS_OF - 86_400_000, 0.02)])).toBe(2);
    expect(await store.upsert('market_snapshot', [row('ETH', 6, AS_OF, -0.03), row('BTC', 12, AS_OF, null)])).toBe(2);
    expect(await store.upsert('market_snapshot', [row('ETH', 7, AS_OF, -0.04)])).toBe(1);
    const latest = await store.snapshot('crypto');
    expect(latest.map((r) => [r.symbol, r.weight, r.change_pct, r.as_of])).toEqual([
      ['BTC', 12, null, AS_OF],
      ['ETH', 7, -0.04, AS_OF],
    ]);
    expect(await store.universes()).toEqual([{ universe: 'crypto', as_of: AS_OF, count: 2 }]);
    expect(await store.snapshot('sp500')).toEqual([]);
  });
});

describe('public source parsers', () => {
  it('reads iShares holdings like the Python SDK', () => {
    const text = readFileSync(join(ROOT, 'packages', 'sdk-python', 'tests', 'market_payloads', 'IVV_holdings_sample.csv'), 'utf8');
    const rows = parseISharesHoldings(text, AS_OF);
    expect(rows.map((r) => [r.symbol, r.sector, r.weight, r.price])).toEqual([
      ['NVDA', 'Information Technology', 0.071, 180],
      ['MSFT', 'Information Technology', 0.063, 500],
      ['JPM', 'Financials', 0.0155, 300],
    ]);
    expect(rows[0]?.name).toBe('NVIDIA CORP');
    expect(() => parseISharesHoldings('nothing', AS_OF)).toThrow(/Ticker/);
    expect(isharesHoldingsDate(text)).toBe(AS_OF);
    expect(parseISharesHoldings(text)[0]?.as_of).toBe(AS_OF);
    expect(() => parseISharesHoldings('Ticker,Name')).toThrow(/as of/);
  });

  it('reads CoinGecko markets', () => {
    const rows = parseCoinGeckoMarkets([
      {
        id: 'bitcoin',
        symbol: 'btc',
        name: 'Bitcoin',
        current_price: 97000,
        market_cap: 1.9e12,
        total_volume: 4.1e10,
        price_change_percentage_24h: -1.25,
        last_updated: '2026-12-08T10:00:00.000Z',
      },
      { id: 'x', symbol: 'x', name: 'No cap', market_cap: null, last_updated: '2026-12-08T10:00:00.000Z' },
      'junk',
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ symbol: 'BTC', weight: 1.9e12, as_of: Date.UTC(2026, 11, 8, 10) });
    expect(rows[0]?.change_pct).toBeCloseTo(-0.0125, 12);
    expect(() => parseCoinGeckoMarkets({})).toThrow(/array/);
  });
});
