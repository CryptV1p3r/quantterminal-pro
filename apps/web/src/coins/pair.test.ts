import { describe, expect, it } from 'vitest';

import { flagIcon, pairIcon, SHEET_COLUMNS, SHEET_ROWS, splitPair } from './pair.ts';
import lock from '../../coin-icons.lock.json' with { type: 'json' };
import sheet from './sheet.json' with { type: 'json' };

const at = (ticker: string) => sheet.coins.split(' ').indexOf(ticker);
const flag = (currency: string) => sheet.coins.split(' ').length + sheet.fiat.split(' ').indexOf(currency);

describe('coin icons', () => {
  it('has the sheet that the pinned list describes', () => {
    expect(sheet.coins.split(' ')).toEqual(Object.keys(lock.coins).sort());
    expect(sheet.fiat.split(' ')).toEqual(Object.keys(lock.fiat).sort());
    const flags = sheet.flags.split(' ');
    expect(flags.slice(Object.keys(lock.fiat).length)).toEqual(lock.countries.map((c) => c.toUpperCase()));
    expect(SHEET_COLUMNS * SHEET_ROWS).toBeGreaterThanOrEqual(Object.keys(lock.coins).length + flags.length);
  });

  it('splits the ways venues write pairs', () => {
    expect(splitPair('BTCUSDT')).toEqual({ base: 'BTC', quote: 'USDT' });
    expect(splitPair('BTC-USDT')).toEqual({ base: 'BTC', quote: 'USDT' });
    expect(splitPair('ETH/BTC')).toEqual({ base: 'ETH', quote: 'BTC' });
    expect(splitPair('ETHBTC')).toEqual({ base: 'ETH', quote: 'BTC' });
    expect(splitPair('SOLFDUSD')).toEqual({ base: 'SOL', quote: 'FDUSD' });
    expect(splitPair('BTCUSDT.P')).toEqual({ base: 'BTC', quote: 'USDT' });
    expect(splitPair('BTC')).toEqual({ base: 'BTC', quote: null });
    expect(splitPair('USDCUSDT')).toEqual({ base: 'USDC', quote: 'USDT' });
    expect(splitPair('BTCTRY')).toEqual({ base: 'BTC', quote: 'TRY' });
  });

  it('finds the coin and what it is priced in', () => {
    expect(pairIcon('BTCUSDT@binance')).toEqual({ base: at('BTC'), quote: at('USDT'), letters: 'BT' });
    expect(pairIcon('BTCEUR@binance')).toMatchObject({ base: at('BTC'), quote: flag('EUR') });
    expect(pairIcon('HYPE@hyperliquid')).toMatchObject({ base: at('HYPE'), quote: null });
    expect(pairIcon('kPEPE@hyperliquid')).toMatchObject({ base: at('PEPE'), quote: null });
    expect(pairIcon('1000SATSUSDT@binance')).toMatchObject({ base: at('SATS'), quote: at('USDT') });
    expect(pairIcon('BTC-USDT@paper')).toMatchObject({ base: at('BTC'), quote: at('USDT') });
  });

  it('shows letters rather than the logo of another asset with the same ticker', () => {
    // A stock, a builder dex's stock and commodity, and a coin without an icon.
    expect(pairIcon('ACE@nyse', 'EQUITY')).toEqual({ base: null, quote: null, letters: 'AC' });
    expect(pairIcon('xyz:META@hyperliquid')).toMatchObject({ base: null, letters: 'ME' });
    expect(pairIcon('xyz:SP500@hyperliquid')).toMatchObject({ base: null, letters: 'SP' });
    expect(pairIcon('NOICONUSDT@binance')).toEqual({ base: null, quote: null, letters: 'NO' });
  });

  it('shows flags for currencies and coins on builder dexes', () => {
    expect(pairIcon('EURUSD@oanda', 'FX')).toMatchObject({ base: flag('EUR'), quote: flag('USD') });
    expect(pairIcon('xyz:JPY@hyperliquid')).toMatchObject({ base: flag('JPY'), quote: null });
    expect(pairIcon('flx:BTC@hyperliquid')).toMatchObject({ base: at('BTC'), quote: null });
  });

  it('finds the flag of a country', () => {
    expect([flagIcon('US'), flagIcon('EU'), flagIcon('UK'), flagIcon('GB')]).toEqual([flag('USD'), flag('EUR'), flag('GBP'), flag('GBP')]);
    expect(flagIcon('DE')).toBe(sheet.coins.split(' ').length + sheet.flags.split(' ').indexOf('DE'));
    expect(flagIcon('XX')).toBeNull();
  });
});
