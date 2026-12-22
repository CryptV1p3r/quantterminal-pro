import { describe, expect, it } from 'vitest';

import { DEFAULT_MARKETS, liveMarketOf, normalizeSymbol, readSettings, venueLabel } from './markets.ts';

describe('normalizeSymbol', () => {
  it('upper-cases Binance pairs and keeps Hyperliquid coins as the venue names them', () => {
    expect(normalizeSymbol('binance', ' btcusdt ')).toBe('BTCUSDT');
    expect(normalizeSymbol('binance', 'xyz:SP500')).toBeNull();
    expect(normalizeSymbol('hyperliquid', 'kPEPE')).toBe('kPEPE');
  });

  it('takes builder-dex coins with their lower-case dex', () => {
    expect(normalizeSymbol('hyperliquid', 'xyz:SP500')).toBe('xyz:SP500');
    expect(normalizeSymbol('hyperliquid', ' XYZ:XYZ100 ')).toBe('xyz:XYZ100');
    for (const bad of ['xyz:', ':SP500', 'xyz:SP 500', 'a:b:c', 'PURR/USDC']) expect(normalizeSymbol('hyperliquid', bad), bad).toBeNull();
  });
});

describe('liveMarketOf', () => {
  it('reads builder-dex instruments', () => {
    expect(liveMarketOf('xyz:SP500@hyperliquid')).toEqual({ venue: 'hyperliquid', symbol: 'xyz:SP500' });
    expect(liveMarketOf('BTCUSDT@binance')).toEqual({ venue: 'binance', symbol: 'BTCUSDT' });
    expect(liveMarketOf('xyz:SP500@binance')).toBeNull();
  });

  it('keeps starred index perps in saved settings', () => {
    const saved = JSON.stringify({ venue: 'hyperliquid', symbol: 'xyz:XYZ100', timeframe: '5m', favorites: ['xyz:SP500@hyperliquid', 'BTC@hyperliquid'] });
    expect(readSettings(saved)).toMatchObject({ venue: 'hyperliquid', symbol: 'xyz:XYZ100', timeframe: '5m', favorites: ['xyz:SP500@hyperliquid', 'BTC@hyperliquid'] });
    expect(DEFAULT_MARKETS.hyperliquid).toEqual(expect.arrayContaining(['xyz:SP500', 'xyz:XYZ100']));
  });
});

describe('venueLabel', () => {
  it('writes the exchanges it knows as they write themselves', () => {
    expect(['nasdaq', 'cme', 'hyperliquid', 'my-csv', 'constructor'].map(venueLabel)).toEqual(['NASDAQ', 'CME', 'Hyperliquid perps', 'my-csv', 'constructor']);
  });
});
