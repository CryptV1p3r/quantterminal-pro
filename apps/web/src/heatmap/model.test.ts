import type { BarSeriesSummary, FundHoldings, MarketQuote, SnapshotRow } from '@quantterminal/sdk';
import type { LiveMarketInfo } from '@quantterminal/sdk/live';
import { describe, expect, it } from 'vitest';

import type { Session } from './closes.ts';
import { categoryOf, isCoin, isPegged } from './coins.ts';
import { assetClassOf, issuerOf, US_STOCKS } from './etfs.ts';
import { baseOf, breadth, byTicker, ChartFinder, coinTiles, etfTiles, firstView, fitView, indexTiles, marketTiles, ownTiles, properName, stepsOf, storedTiles, tickerOf, universeOf, venueTiles, type MapFilters, type MapView } from './model.ts';

const SHOWN: MapFilters = { unpriced: false, pegged: false, bitcoin: true };
const DAY = 86_400_000;
const MONDAY = Date.UTC(2026, 11, 21);

function quote(symbol: string, given: Partial<MarketQuote> = {}): MarketQuote {
  return { id: symbol.toLowerCase(), symbol, name: symbol, image: null, price: 100, change: { '1h': 0.001, '24h': 0.01, '7d': 0.05, '30d': 0.1, '1y': 0.5 }, marketCap: 1_000, dilutedCap: 2_000, volume: 10, high24h: null, low24h: null, updatedMs: null, ...given };
}

function market(symbol: string, given: Partial<LiveMarketInfo> = {}): LiveMarketInfo {
  const perp = given.venue === 'hyperliquid';
  return { venue: 'binance', symbol, base: symbol.replace(/USDT$/, ''), quote: perp ? 'USDC' : 'USDT', dex: null, price: 10, changePct: 2, volumeUsd: 1_000, openInterestUsd: perp ? 500 : null, funding: perp ? 0.0001 : null, ...given } as LiveMarketInfo;
}

const holding = (symbol: string, value: number, sector = 'Information Technology', price = 100) => ({ symbol, name: `${symbol} CORP`, sector, weight: value / 10, value, price });
const fund: FundHoldings = { asOf: MONDAY, holdings: [holding('AAPL', 60), holding('BRKB', 30, 'Financials'), holding('XOM', 10, 'Energy')] } as FundHoldings;
const sessions: readonly Session[] = [
  { date: MONDAY, closes: { XOM: [110, 1_000] } },
  { date: MONDAY - 3 * DAY, closes: { XOM: [100, 1_000] } },
];
const nothing = new ChartFinder([]);

describe('views', () => {
  it('starts with what a map offers and puts back choices it does not', () => {
    expect(firstView('sp500')).toEqual({ universe: 'sp500', size: 'cap', color: '24h', group: 'sector' });
    expect(firstView('binance')).toEqual({ universe: 'binance', size: 'volume', color: '24h', group: 'none' });
    expect(fitView({ universe: 'hyperliquid', size: 'interest', color: 'funding', group: 'dex' })).toEqual({ universe: 'hyperliquid', size: 'interest', color: 'funding', group: 'dex' });
    expect(fitView({ universe: 'etfs', size: 'diluted', color: 'funding', group: 'dex' })).toEqual({ universe: 'etfs', size: 'cap', color: '24h', group: 'class' });
  });

  it('describes a snapshot kept in the lake', () => {
    expect(universeOf('stored:sp500')).toMatchObject({ kind: 'mine', label: 'S&P 500 file' });
    expect(universeOf('stored:my-list').label).toBe('my-list');
  });

  it('needs a larger move for the same color on coins and on longer windows', () => {
    const view = firstView('sp500');
    expect(stepsOf(view)).toEqual([0.01, 0.02, 0.03]);
    expect(stepsOf(firstView('coins'))[2]).toBeGreaterThan(stepsOf(view)[2]);
    expect(stepsOf({ ...view, color: '1y' })[0]).toBeGreaterThan(stepsOf(view)[0]);
    expect(stepsOf({ ...firstView('hyperliquid'), color: 'funding' })).toEqual([0.25, 0.6, 1.2]);
  });
});

describe('charts', () => {
  const finder = new ChartFinder(
    [
      market('BTCUSDC', { base: 'BTC', quote: 'USDC' }),
      market('BTCUSDT'),
      market('ETHBTC', { base: 'ETH', quote: 'BTC' }),
      market('BTC', { venue: 'hyperliquid', base: 'BTC' }),
      market('kPEPE', { venue: 'hyperliquid', base: 'kPEPE' }),
      market('xyz:NVDA', { venue: 'hyperliquid', base: 'NVDA', dex: 'xyz' }),
      market('xyz:AAPL', { venue: 'hyperliquid', base: 'AAPL', dex: 'xyz' }),
    ],
    [
      { instrument: 'AAPL@nasdaq', assetClass: 'EQUITY' },
      { instrument: 'BTCUSD@coinbase', assetClass: 'CRYPTO' },
      { instrument: 'OLD-USD@kraken', assetClass: 'CRYPTO' },
    ],
  );

  it('opens the most traded dollar pair of a coin before saved bars', () => {
    expect(finder.coin('btc')).toBe('BTCUSDC@binance');
    expect(finder.coin('PEPE')).toBe('kPEPE@hyperliquid');
    expect(finder.coin('ETH')).toBeNull();
    expect(finder.coin('OLD')).toBe('OLD-USD@kraken');
  });

  it('opens saved bars of a share before a perp that follows it', () => {
    expect(finder.share('AAPL')).toBe('AAPL@nasdaq');
    expect(finder.share('NVDA')).toBe('xyz:NVDA@hyperliquid');
    expect(finder.share('BTC')).toBeNull();
  });

  it('reads tickers written in different ways', () => {
    expect(['BRK B', 'BRK.B', 'brk.b', 'BRKB'].map(tickerOf)).toEqual(['BRKB', 'BRKB', 'BRKB', 'BRKB']);
    expect(['BTCUSDT@binance', 'BTC-USD@coinbase', 'AAPL@nasdaq', 'USD@x'].map(baseOf)).toEqual(['BTC', 'BTC', 'AAPL', 'USD']);
  });
});

describe('index maps', () => {
  const view = firstView('sp500');
  const quotes = [quote('AAPL', { name: 'Apple', image: 'https://img/aapl.png' })];

  it('sizes members by what the fund holds and falls back to closing prices', () => {
    const { tiles, unpriced } = indexTiles(view, fund, quotes, sessions, SHOWN, new ChartFinder([], [{ instrument: 'AAPL@nasdaq', assetClass: 'EQUITY' }]));
    expect(tiles.map((t) => [t.id, t.name, t.group, t.size])).toEqual([
      ['AAPL', 'Apple', 'Technology', 60],
      ['XOM', 'Xom Corp', 'Energy', 10],
    ]);
    expect(tiles[0]).toMatchObject({ value: 0.01, closedAt: null, weight: 0.6, instrument: 'AAPL@nasdaq', image: { url: 'https://img/aapl.png', framed: true } });
    expect(tiles[1]).toMatchObject({ price: 110, closedAt: MONDAY, weight: 0.1, instrument: null });
    expect(tiles[1]?.value).toBeCloseTo(0.1, 12);
    expect(unpriced).toEqual({ count: 1, share: 0.3 });
  });

  it('shows members without a price in grey when asked to', () => {
    const { tiles } = indexTiles(view, fund, quotes, sessions, { ...SHOWN, unpriced: true }, nothing);
    expect(tiles.find((t) => t.id === 'BRKB')).toMatchObject({ value: null, size: 30, price: 100 });
  });

  it('does not take the old price of a token nobody trades for a live one', () => {
    const stale = quote('XOM', { price: 80, change: { '1h': null, '24h': null, '7d': 0.2, '30d': 0.4, '1y': null } });
    const { tiles } = indexTiles(view, fund, [stale], sessions, SHOWN, nothing);
    expect(tiles).toHaveLength(1);
    expect(tiles[0]).toMatchObject({ id: 'XOM', price: 110, closedAt: MONDAY });
  });

  it('leaves out members without volume when volume gives the size, and adds listings the fund does not hold', () => {
    const byVolume: MapView = { ...firstView('usmarket'), size: 'volume' };
    const all = [quotes[0]!, quote('TSMC', { volume: 77 })];
    expect(marketTiles(byVolume, fund, all, sessions, SHOWN, nothing).tiles.map((t) => [t.id, t.size, t.group])).toEqual([
      ['AAPL', 10, 'Technology'],
      ['tsmc', 77, 'Other listings'],
    ]);
    expect(marketTiles(firstView('usmarket'), fund, all, sessions, SHOWN, nothing).tiles.map((t) => t.id)).toEqual(['AAPL', 'XOM']);
  });

  it('takes the more traded of two assets with one ticker', () => {
    expect(byTicker([quote('AAPL', { id: 'a', volume: 1 }), quote('aapl', { id: 'b', volume: 9 }), quote('AAPL', { id: 'c', volume: null })]).get('AAPL')?.id).toBe('b');
  });

  it('writes the names of holdings files in mixed case', () => {
    expect(properName('BANK OF AMERICA CORP')).toBe('Bank of America Corp');
    expect(properName('AT&T INC')).toBe('AT&T Inc');
    expect(properName('Apple')).toBe('Apple');
  });
});

describe('coin and fund maps', () => {
  const flat = { '1h': 0, '24h': 0.0002, '7d': 0.0001, '30d': 0.001, '1y': 0 };
  const coins = [quote('BTC', { id: 'bitcoin', marketCap: 900 }), quote('USDT', { id: 'tether', name: 'Tether', price: 1, change: flat }), quote('ETH', { id: 'ethereum' }), quote('ETH', { id: 'ethereum' }), quote('NVDAX', { id: 'nvidia-xstock' }), quote('NOCAP', { marketCap: null })];

  it('hides pegged coins, tokenized shares and coins listed twice', () => {
    const { tiles, hidden } = coinTiles(firstView('coins'), coins, SHOWN, nothing);
    expect(tiles.map((t) => t.id)).toEqual(['bitcoin', 'ethereum']);
    expect(hidden).toBe(1);
  });

  it('leaves out Bitcoin and shows pegged coins when asked to', () => {
    const { tiles, hidden } = coinTiles({ ...firstView('coins'), group: 'category' }, coins, { unpriced: false, pegged: true, bitcoin: false }, nothing);
    expect(tiles.map((t) => [t.id, t.group])).toEqual([
      ['tether', 'Stable'],
      ['ethereum', 'Smart contracts'],
    ]);
    expect(hidden).toBe(1);
  });

  it('uses the market cap where the diluted value is unknown', () => {
    const { tiles } = coinTiles({ ...firstView('coins'), size: 'diluted' }, [quote('A'), quote('B', { dilutedCap: null })], SHOWN, nothing);
    expect(tiles.map((t) => t.size)).toEqual([2_000, 1_000]);
  });

  it('tells a pegged coin from a quiet one', () => {
    expect(isPegged(quote('USDC', { price: 1, change: flat }))).toBe(true);
    expect(isPegged(quote('BUIDL', { name: 'Treasury Fund', price: 104, change: flat }))).toBe(true);
    expect(isPegged(quote('LEO', { price: 9, change: flat }))).toBe(false);
    expect(isPegged(quote('NEW', { price: 1, change: { ...flat, '24h': null } }))).toBe(false);
    expect(isPegged(quote('ADA', { price: 1, change: { ...flat, '7d': 0.08 } }))).toBe(false);
  });

  it('puts coins into categories', () => {
    expect([categoryOf('bitcoin'), categoryOf('dogecoin'), categoryOf('never-heard-of')]).toEqual(['Money', 'Memes', 'Other coins']);
    expect([isCoin('bitcoin'), isCoin('apple-xstock'), isCoin('figure-heloc')]).toEqual([true, false, false]);
  });

  it('groups funds by what they hold or who runs them', () => {
    const funds = [quote('IVV', { name: 'iShares Core S&P 500 ETF' }), quote('TQQQ', { name: 'ProShares UltraPro QQQ 3x' }), quote('TLT', { name: 'iShares 20+ Year Treasury Bond ETF' }), quote('OLD', { change: { '1h': null, '24h': null, '7d': null, '30d': null, '1y': null } })];
    const { tiles, unpriced } = etfTiles(firstView('etfs'), funds, SHOWN, nothing);
    expect(tiles.map((t) => [t.id, t.group])).toEqual([
      ['ivv', US_STOCKS],
      ['tqqq', 'Leveraged and inverse'],
      ['tlt', 'Bonds'],
    ]);
    expect(unpriced).toEqual({ count: 1, share: 0.25 });
    expect(etfTiles({ ...firstView('etfs'), group: 'issuer' }, funds, SHOWN, nothing).tiles.map((t) => t.group)).toEqual(['iShares', 'ProShares', 'iShares']);
  });

  it('reads the asset class from a name', () => {
    const classes: Record<string, string> = {
      'iShares Bitcoin Trust ETF': 'Crypto',
      'SPDR Gold Shares': 'Commodities',
      'Vanguard Real Estate ETF': 'Real estate',
      'iShares MSCI Emerging Markets ETF': 'International stocks',
      'VanEck Semiconductor ETF': 'Sector and theme',
      'JPMorgan Equity Premium Income ETF': 'Option income',
      'Direxion Daily Semiconductor Bull 3X Shares': 'Leveraged and inverse',
      'Vanguard Total Stock Market ETF': US_STOCKS,
    };
    expect(Object.fromEntries(Object.keys(classes).map((name) => [name, assetClassOf(name)]))).toEqual(classes);
    expect([issuerOf('SPDR S&P 500 ETF Trust'), issuerOf('Some Other Fund')]).toEqual(['State Street', 'Others']);
  });
});

describe('exchange maps', () => {
  it('shows a Binance coin once, by its most traded dollar pair', () => {
    const list = [market('BTCUSDC', { base: 'BTC', quote: 'USDC', volumeUsd: 900 }), market('BTCUSDT', { volumeUsd: 800 }), market('ETHBTC', { base: 'ETH', quote: 'BTC' }), market('USDCUSDT', { base: 'USDC' }), market('NEWUSDT', { base: 'NEW', changePct: null })];
    const { tiles, hidden } = venueTiles(firstView('binance'), list, SHOWN);
    expect(tiles.map((t) => [t.id, t.label, t.name, t.size, t.value])).toEqual([['BTCUSDC@binance', 'BTC', 'BTC / USDC', 900, 0.02]]);
    expect(hidden).toBe(1);
  });

  it('groups perps by their exchange and colors them by a yearly funding rate', () => {
    const list = [market('BTC', { venue: 'hyperliquid', base: 'BTC' }), market('xyz:NVDA', { venue: 'hyperliquid', base: 'NVDA', dex: 'xyz', funding: null, changePct: null })];
    const { tiles } = venueTiles({ ...firstView('hyperliquid'), color: 'funding', size: 'interest' }, list, SHOWN);
    expect(tiles.map((t) => [t.label, t.group, t.size])).toEqual([
      ['BTC', 'Hyperliquid', 500],
      ['NVDA', 'xyz dex', 500],
    ]);
    expect(tiles[0]?.value).toBeCloseTo(0.0001 * 24 * 365, 12);
    expect(tiles[1]?.value).toBeNull();
    // Without a change there is nothing to color by change.
    expect(venueTiles(firstView('hyperliquid'), list, SHOWN).tiles.map((t) => t.label)).toEqual(['BTC']);
  });
});

describe('own symbols', () => {
  const summary = (given: { last: number; reference: number | null; firstOpen?: number; traded?: number; assetClass?: string }): BarSeriesSummary =>
    ({ assetClass: given.assetClass ?? 'EQUITY', lastClose: given.last, firstOpen: given.firstOpen ?? given.last, day: { referenceClose: given.reference, traded: given.traded ?? 500 } }) as unknown as BarSeriesSummary;
  const view = firstView('mine');
  const none = () => null;

  it('measures the last close against the close a day before, or the first open of a shorter series', () => {
    const { tiles } = ownTiles(view, new Map([['AAPL@nasdaq', summary({ last: 110, reference: 100 })], ['NEW@nasdaq', summary({ last: 90, reference: null, firstOpen: 120 })]]), [], none);
    expect(tiles.map((t) => [t.label, t.group, t.size, t.value])).toEqual([
      ['AAPL', 'Stocks', 500, 0.1],
      ['NEW', 'Stocks', 500, -0.25],
    ]);
  });

  it('keeps the direction of a change below zero, where spreads trade', () => {
    const { tiles } = ownTiles(view, new Map([['CLZ@nymex', summary({ last: -5, reference: -10, assetClass: 'FUTURES' })], ['FLAT@nymex', summary({ last: 1, reference: 0, assetClass: 'FUTURES' })]]), [], none);
    expect(tiles.map((t) => [t.label, t.value])).toEqual([
      ['CLZ', 0.5],
      ['FLAT', null],
    ]);
  });

  it('takes the venue\'s figures for a listed market and leaves out what nobody knows anything of', () => {
    const { tiles } = ownTiles(view, new Map([['BTCUSDT@binance', summary({ last: 1, reference: 2, assetClass: 'CRYPTO' })]]), ['BTCUSDT@binance', 'GONE@binance'], (id) => (id === 'BTCUSDT@binance' ? market('BTCUSDT', { changePct: -3 }) : null));
    expect(tiles.map((t) => [t.id, t.label, t.group, t.value, t.size])).toEqual([['BTCUSDT@binance', 'BTCUSDT', 'Crypto', -0.03, 1_000]]);
  });

  it('shows a snapshot kept in the lake', () => {
    const rows = [{ symbol: 'AAPL', name: 'Apple', sector: 'Tech', weight: 5, price: 10, change_pct: -0.02, volume: null }, { symbol: 'NONE', name: 'None', sector: 'Tech', weight: 0, price: null, change_pct: null, volume: null }] as SnapshotRow[];
    expect(storedTiles(firstView('stored:sp500'), rows, (s) => `${s}@nasdaq`).tiles.map((t) => [t.id, t.group, t.size, t.value, t.instrument])).toEqual([['AAPL', 'Tech', 5, -0.02, 'AAPL@nasdaq']]);
  });
});

describe('breadth', () => {
  it('counts what rose and fell and weighs the average by size', () => {
    expect(breadth([{ size: 3, value: 0.5 }, { size: 1, value: -0.5 }, { size: 9, value: null }, { size: 1, value: 0 }])).toEqual({ up: 1, down: 1, average: 0.2 });
    expect(breadth([])).toEqual({ up: 0, down: 0, average: null });
  });
});
