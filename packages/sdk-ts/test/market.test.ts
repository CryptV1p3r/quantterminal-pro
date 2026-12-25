import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MARKET_DATA_DDL,
  MarketDataError,
  MarketStore,
  assetQuotesUrl,
  coinQuotesUrl,
  detectMarketTable,
  isharesHoldingsDate,
  parseAssetQuotes,
  parseCoinGeckoMarkets,
  parseCoinQuotes,
  parseISharesFund,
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
    await store.removeMacroEvents(['ism', 'ecb', "it's not there"]);
    await store.removeMacroEvents([]);
    expect((await store.macroEvents()).map((e) => e.event_id)).toEqual(['cpi', 'nfp']);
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

  it('reads the holdings layout of late 2026 like the Python SDK', () => {
    const text = readFileSync(join(ROOT, 'packages', 'sdk-python', 'tests', 'market_payloads', 'IVV_latest_holdings_sample.csv'), 'utf8');
    const fund = parseISharesFund(text);
    expect(fund.fund).toBe('iShares Core S&P 500 ETF');
    expect(fund.asOf).toBe(Date.UTC(2026, 11, 18));
    // Rights without a weight, an escrow line without a ticker, cash and futures are left out.
    expect(fund.holdings.map((h) => [h.symbol, h.sector, h.weight, h.value, h.price])).toEqual([
      ['NVDA', 'Information Technology', 0.071, 45e9, 180],
      ['BRK B', 'Financials', 0.0158, 10e9, 500],
      ['BF B', 'Consumer Staples', 0, 15e6, 30],
    ]);
    expect(parseISharesHoldings(text).map((r) => r.symbol)).toEqual(['NVDA', 'BRK B', 'BF B']);
  });

  it('reads quotes of coins and tokenized shares', () => {
    const [btc, bare] = parseCoinQuotes([
      {
        id: 'bitcoin',
        symbol: 'btc',
        name: 'Bitcoin',
        image: 'https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png?1',
        current_price: 45444,
        market_cap: 9.1e11,
        fully_diluted_valuation: 9.5e11,
        total_volume: 2.3e10,
        high_24h: 45853,
        low_24h: 44547,
        last_updated: '2026-12-22T15:15:55.000Z',
        price_change_percentage_24h: 0.6,
        price_change_percentage_1h_in_currency: -0.75,
        price_change_percentage_24h_in_currency: 0.5,
        price_change_percentage_1y_in_currency: -49.5,
      },
      // An image elsewhere is not loaded; a missing figure is null, not zero.
      { id: 'x', symbol: 'x', name: '', image: 'https://example.test/x.png', price_change_percentage_24h: 2 },
      { symbol: 'no id' },
      'junk',
    ]);
    expect(btc).toMatchObject({ symbol: 'BTC', price: 45444, marketCap: 9.1e11, dilutedCap: 9.5e11, volume: 2.3e10, updatedMs: Date.UTC(2026, 11, 22, 15, 15, 55) });
    expect(btc?.change).toEqual({ '1h': -0.0075, '24h': 0.005, '7d': null, '30d': null, '1y': -0.495 });
    expect(bare).toMatchObject({ symbol: 'X', name: 'X', image: null, price: null, updatedMs: null });
    expect(bare?.change['24h']).toBe(0.02);

    const [brk] = parseAssetQuotes([
      { id: 'berkshire', symbol: 'brk.b', name: 'Berkshire Hathaway', asset_type: 'stock', image: null, tokenized_market_data: { current_price: 577, market_cap: 4e6, last_updated: '2026-12-22T15:11:10Z', price_change_percentage_7d_in_currency: 1.5 } },
      { id: 'no-market', symbol: 'nm', name: 'No market', tokenized_market_data: null },
    ]);
    expect(brk).toMatchObject({ symbol: 'BRK.B', name: 'Berkshire Hathaway', price: 577 });
    expect(brk?.change['7d']).toBe(0.015);
    expect(() => parseAssetQuotes({ status: { error_code: 429 } })).toThrow(/array/);
    // A share without a logo of its own comes with the mark of the company that tokenized it.
    const image = (file: string) => parseAssetQuotes([{ id: 'x', symbol: 'x', image: `https://coin-images.coingecko.com/coins/images/1/large/${file}?1`, tokenized_market_data: {} }])[0]?.image;
    expect(image('dinari-logo-green-with-margin.png')).toBeNull();
    expect(image('tjx.png')).toMatch(/tjx\.png/);
  });

  it('asks for every window at once', () => {
    expect(coinQuotesUrl(2)).toBe('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=2&price_change_percentage=1h%2C24h%2C7d%2C30d%2C1y');
    expect(new URL(assetQuotesUrl('stock', { symbols: ['NVDA', 'BRK.B'] })).searchParams.get('symbols')).toBe('nvda,brk.b');
    expect(new URL(assetQuotesUrl('etf', { page: 1 })).searchParams.get('page')).toBe('1');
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
      { id: 'other-bitcoin', symbol: 'BTC', name: 'Same ticker', market_cap: 5, last_updated: '2026-12-08T09:59:00.000Z' },
      { id: 'ether', symbol: 'eth', name: 'Ether', market_cap: 4e11, last_updated: '2026-12-08T09:59:30.000Z' },
      'junk',
    ]);
    // One snapshot has one time, whatever each coin's last trade was.
    expect(rows.map((r) => [r.symbol, r.as_of])).toEqual([['BTC', Date.UTC(2026, 11, 8, 10)], ['ETH', Date.UTC(2026, 11, 8, 10)]]);
    expect(rows[0]).toMatchObject({ symbol: 'BTC', weight: 1.9e12, as_of: Date.UTC(2026, 11, 8, 10) });
    expect(rows[0]?.change_pct).toBeCloseTo(-0.0125, 12);
    expect(() => parseCoinGeckoMarkets({})).toThrow(/array/);
  });
});
