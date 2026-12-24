import type { LiveMarketInfo } from '@quantterminal/sdk/live';
import { describe, expect, it } from 'vitest';

import { ALL_GROUPS, filterMarkets, formatPct, formatPrice, formatUsd, groupsOf, listedSymbol, MAIN_DEX, marketTitle } from './browse.ts';

function market(symbol: string, base: string, quote: string, volumeUsd: number | null): LiveMarketInfo {
  return { venue: 'binance', symbol, base, quote, price: 1, changePct: 0, quoteVolume: volumeUsd, volumeUsd, funding: null, openInterestUsd: null, maxLeverage: null, dex: null };
}

function perp(symbol: string, quote: string, volumeUsd: number): LiveMarketInfo {
  const colon = symbol.indexOf(':');
  return { ...market(symbol, symbol.slice(colon + 1), quote, volumeUsd), venue: 'hyperliquid', dex: colon < 0 ? null : symbol.slice(0, colon), funding: 0, maxLeverage: 10 };
}

// Hyperliquid perps on the first dex and builder dexes, in volume order.
const PERPS = [
  perp('BTC', 'USDC', 3e9),
  perp('xyz:GOLD', 'USDC', 8e8),
  perp('xyz:SP500', 'USDC', 4.6e8),
  perp('ESPORTS', 'USDC', 4e8),
  perp('xyz:XYZ100', 'USDC', 3.1e8),
  perp('flx:OIL', 'USDH', 2e8),
  perp('kPEPE', 'USDC', 1e8),
];

// Volume order, as fetchLiveMarkets returns it.
const MARKETS = [
  market('BTCUSDT', 'BTC', 'USDT', 2e9),
  market('ETHUSDT', 'ETH', 'USDT', 1e9),
  market('ETHBTC', 'ETH', 'BTC', 5e8),
  market('BTCUSDC', 'BTC', 'USDC', 3e8),
  market('WBTCUSDT', 'WBTC', 'USDT', 1e8),
  market('BTCTRY', 'BTC', 'TRY', 9e7),
  market('PEPEUSDT', 'PEPE', 'USDT', 8e7),
  market('SOLBTC', 'SOL', 'BTC', null),
];

describe('filterMarkets', () => {
  it('keeps volume order without a query', () => {
    expect(filterMarkets(MARKETS, '').map((m) => m.symbol)).toEqual(MARKETS.map((m) => m.symbol));
  });

  it('ranks exact symbol or base, then symbol prefix, base prefix, then substring', () => {
    expect(filterMarkets(MARKETS, 'btc').map((m) => m.symbol)).toEqual(['BTCUSDT', 'BTCUSDC', 'BTCTRY', 'ETHBTC', 'WBTCUSDT', 'SOLBTC']);
    expect(filterMarkets(MARKETS, 'ethbtc').map((m) => m.symbol)).toEqual(['ETHBTC']);
  });

  it('reads pair notation and filters by quote', () => {
    expect(filterMarkets(MARKETS, 'ETH/BTC').map((m) => m.symbol)).toEqual(['ETHBTC']);
    expect(filterMarkets(MARKETS, 'btc', 'USDT').map((m) => m.symbol)).toEqual(['BTCUSDT', 'WBTCUSDT']);
    expect(filterMarkets(MARKETS, '', ALL_GROUPS)).toHaveLength(MARKETS.length);
    expect(filterMarkets(MARKETS, 'nothing')).toEqual([]);
  });

  it('finds the index perps by their futures tickers and index names, ahead of other matches', () => {
    const symbols = (q: string) => filterMarkets(PERPS, q).map((m) => m.symbol);
    expect(symbols('ES')[0]).toBe('xyz:SP500');
    expect(symbols('es')).toEqual(['xyz:SP500', 'ESPORTS']);
    expect(symbols('NQ')).toEqual(['xyz:XYZ100']);
    expect(symbols('nasdaq')).toEqual(['xyz:XYZ100']);
    expect(symbols('S&P')).toEqual(['xyz:SP500', 'ESPORTS']);
    expect(symbols('s&p 500')).toEqual(['xyz:SP500']);
    expect(symbols('spx')).toEqual(['xyz:SP500']);
    // The full name and the coin without its dex both find it.
    expect(symbols('xyz:sp500')).toEqual(['xyz:SP500']);
    expect(symbols('SP500')).toEqual(['xyz:SP500']);
    expect(symbols('xyz')).toEqual(['xyz:GOLD', 'xyz:SP500', 'xyz:XYZ100']);
    expect(marketTitle({ symbol: 'xyz:XYZ100', venue: 'hyperliquid' })?.title).toBe('Nasdaq-100 index perp');
    expect(marketTitle({ symbol: 'xyz:XYZ100', venue: 'hyperliquid' })?.note).toMatch(/separate from the CME NQ contract/);
    expect(marketTitle({ symbol: 'BTC', venue: 'hyperliquid' })).toBeNull();
  });

  it('filters Hyperliquid perps by dex', () => {
    expect(filterMarkets(PERPS, '', MAIN_DEX).map((m) => m.symbol)).toEqual(['BTC', 'ESPORTS', 'kPEPE']);
    expect(filterMarkets(PERPS, '', 'xyz').map((m) => m.symbol)).toEqual(['xyz:GOLD', 'xyz:SP500', 'xyz:XYZ100']);
    expect(filterMarkets(PERPS, 'es', 'xyz').map((m) => m.symbol)).toEqual(['xyz:SP500']);
  });
});

describe('groupsOf', () => {
  it('counts quotes on Binance and dexes on Hyperliquid, most used first', () => {
    expect(groupsOf(MARKETS)).toEqual([
      { group: 'USDT', count: 4 },
      { group: 'BTC', count: 2 },
      { group: 'TRY', count: 1 },
      { group: 'USDC', count: 1 },
    ]);
    expect(groupsOf(PERPS)).toEqual([
      { group: MAIN_DEX, count: 3 },
      { group: 'xyz', count: 3 },
      { group: 'flx', count: 1 },
    ]);
  });
});

describe('listedSymbol', () => {
  it('takes the listed spelling of a symbol typed in another case', () => {
    const listed = PERPS.map((m) => m.symbol);
    expect(listedSymbol('xyz:sp500', listed)).toBe('xyz:SP500');
    expect(listedSymbol('KPEPE', listed)).toBe('kPEPE');
    expect(listedSymbol('BTC', listed)).toBe('BTC');
    expect(listedSymbol('NEWCOIN', listed)).toBe('NEWCOIN');
    expect(listedSymbol('xyz:sp500', null)).toBe('xyz:sp500');
  });
});

describe('formats', () => {
  it('prints prices without exponents', () => {
    expect(formatPrice(97_012.345)).toBe('97,012.35');
    expect(formatPrice(2.35114)).toBe('2.3511');
    expect(formatPrice(0.0000214)).toBe('0.0000214');
    expect(formatPrice(0.021402)).toBe('0.021402');
    expect(formatPrice(0)).toBe('0');
    expect(formatPrice(null)).toBe('—');
  });

  it('prints dollar volumes compactly', () => {
    expect(formatUsd(1_986_865_363)).toBe('$1.99B');
    expect(formatUsd(456_700_000)).toBe('$457M');
    expect(formatUsd(12_300)).toBe('$12.3K');
    expect(formatUsd(950)).toBe('$950');
    expect(formatUsd(null)).toBe('—');
  });

  it('signs percentages', () => {
    expect(formatPct(1.234)).toBe('+1.23%');
    expect(formatPct(-0.5)).toBe('−0.50%');
    expect(formatPct(-0.001)).toBe('0.00%');
    expect(formatPct(0.001161, 4)).toBe('+0.0012%');
    expect(formatPct(null)).toBe('—');
  });
});
