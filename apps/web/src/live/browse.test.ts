import type { LiveMarketInfo } from '@quantterminal/sdk/live';
import { describe, expect, it } from 'vitest';

import { ALL_QUOTES, filterMarkets, formatPct, formatPrice, formatUsd, quotesOf } from './browse.ts';

function market(symbol: string, base: string, quote: string, volumeUsd: number | null): LiveMarketInfo {
  return { venue: 'binance', symbol, base, quote, price: 1, changePct: 0, quoteVolume: volumeUsd, volumeUsd, funding: null, openInterestUsd: null, maxLeverage: null };
}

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
    expect(filterMarkets(MARKETS, '', ALL_QUOTES)).toHaveLength(MARKETS.length);
    expect(filterMarkets(MARKETS, 'nothing')).toEqual([]);
  });
});

describe('quotesOf', () => {
  it('counts quotes, most used first', () => {
    expect(quotesOf(MARKETS)).toEqual([
      { quote: 'USDT', count: 4 },
      { quote: 'BTC', count: 2 },
      { quote: 'TRY', count: 1 },
      { quote: 'USDC', count: 1 },
    ]);
  });
});

describe('formats', () => {
  it('prints prices without exponents', () => {
    expect(formatPrice(97_012.345)).toBe('97,012.35');
    expect(formatPrice(2.35114)).toBe('2.3511');
    expect(formatPrice(0.0000214)).toBe('0.0000214');
    expect(formatPrice(0.021402)).toBe('0.021402');
    expect(formatPrice(0)).toBe('0');
    expect(formatPrice(null)).toBe('–');
  });

  it('prints dollar volumes compactly', () => {
    expect(formatUsd(1_986_865_363)).toBe('$1.99B');
    expect(formatUsd(456_700_000)).toBe('$457M');
    expect(formatUsd(12_300)).toBe('$12.3K');
    expect(formatUsd(950)).toBe('$950');
    expect(formatUsd(null)).toBe('–');
  });

  it('signs percentages', () => {
    expect(formatPct(1.234)).toBe('+1.23%');
    expect(formatPct(-0.5)).toBe('−0.50%');
    expect(formatPct(-0.001)).toBe('0.00%');
    expect(formatPct(0.001161, 4)).toBe('+0.0012%');
    expect(formatPct(null)).toBe('–');
  });
});
