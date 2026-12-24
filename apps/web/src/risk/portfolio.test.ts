import type { NormalizedBar, PortfolioPosition } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { baseTicker, customScenario, equalWeight, guessFactor, holdingNames, holdingsFromPositions, neededInstruments, parseField, riskInput, type BarSource, type HoldingRow } from './portfolio.ts';

const DAY = 86_400_000;

function bars(symbol: string, venue: string, assetClass: NormalizedBar['asset_class'], closes: number[]): NormalizedBar[] {
  return closes.map((close, i) => ({
    symbol,
    venue,
    asset_class: assetClass,
    timeframe: '1d',
    ts_open: 1_704_067_200_000 + i * DAY,
    open: close,
    high: close,
    low: close,
    close,
    volume: 1,
    quote_volume: close,
    trades_count: 1,
  }));
}

const series: Record<string, NormalizedBar[]> = {
  'BTCUSDT@binance': bars('BTCUSDT', 'binance', 'CRYPTO', [100, 102, 101]),
  'BTCUSDT@bybit': bars('BTCUSDT', 'bybit', 'CRYPTO', [100, 103, 104]),
  'SPY@arca': bars('SPY', 'arca', 'EQUITY', [500, 505, 498]),
  'TLT@nasdaq': bars('TLT', 'nasdaq', 'EQUITY', [90, 91, 92]),
};
const source: BarSource = {
  instruments: Object.keys(series).sort(),
  daily: (i) => series[i] ?? null,
  last: (i) => {
    const bar = series[i]?.at(-1);
    return bar === undefined ? null : { close: bar.close, assetClass: bar.asset_class };
  },
  loading: () => false,
};

const row = (instrument: string, quantity: number, extra: Partial<HoldingRow> = {}): HoldingRow => ({
  id: instrument,
  instrument,
  quantity,
  assetClass: 'CRYPTO',
  price: null,
  duration: null,
  convexity: null,
  ...extra,
});

function position(symbol: string, venue: string, net_qty: number, mark_price: number): PortfolioPosition {
  return {
    position_id: `${symbol}-${venue}`,
    account_id: 'paper',
    venue,
    asset_class: 'EQUITY',
    symbol,
    net_qty,
    avg_entry: mark_price,
    mark_price,
    unrealized_pnl: 0,
    realized_pnl: 0,
    margin_used: 0,
    delta_exposure: net_qty * mark_price,
    beta_benchmark: 1,
  };
}

describe('risk cockpit inputs', () => {
  it('maps tickers to factors', () => {
    expect(baseTicker('BTCUSDT@binance')).toBe('BTC');
    expect(baseTicker('BTC-USD@coinbase')).toBe('BTC');
    expect(baseTicker('SPY@arca')).toBe('SPY');
    expect(guessFactor('SPY', source.instruments)).toBe('SPY@arca');
    expect(guessFactor('QQQ', source.instruments)).toBeNull();
  });

  it('names a symbol held at two venues by its instrument', () => {
    expect(holdingNames([row('BTCUSDT@binance', 1), row('SPY@arca', 1), row('BTCUSDT@bybit', 1)])).toEqual(['BTCUSDT@binance', 'SPY', 'BTCUSDT@bybit']);
  });

  it('builds the engine input with optional fields only when given', () => {
    const input = riskInput(
      [row('BTCUSDT@binance', 0.5), row('TLT@nasdaq', 10, { assetClass: 'BOND', price: 91.5, duration: 16.5, convexity: 3.6 })],
      { SPY: 'SPY@arca', QQQ: null, BTC: 'BTCUSDT@binance' },
      source,
    );
    expect(input.holdings).toEqual([
      { symbol: 'BTCUSDT', asset_class: 'CRYPTO', quantity: 0.5 },
      { symbol: 'TLT', asset_class: 'BOND', quantity: 10, price: 91.5, duration: 16.5, convexity: 3.6 },
    ]);
    expect(input.prices.map((p) => [p.name, p.close])).toEqual([
      ['BTCUSDT', [100, 102, 101]],
      ['TLT', [90, 91, 92]],
    ]);
    expect(input.factors?.map((f) => f.name)).toEqual(['SPY', 'BTC']);
    expect(input.factors?.[0]?.ts).toEqual(series['SPY@arca']?.map((b) => b.ts_open));
  });

  it('names the instruments whose bars the report needs', () => {
    expect(neededInstruments([row('TLT@nasdaq', 1), row('BTCUSDT@binance', 1)], { SPY: 'SPY@arca', QQQ: null, BTC: 'BTCUSDT@binance' })).toEqual(['BTCUSDT@binance', 'SPY@arca', 'TLT@nasdaq']);
    expect(neededInstruments([], { SPY: 'SPY@arca' })).toEqual([]);
  });

  it('refuses holdings it cannot price', () => {
    expect(() => riskInput([], {}, source)).toThrow('add a holding');
    expect(() => riskInput([row('ETHUSDT@binance', 1)], {}, source)).toThrow('no daily bars');
    expect(() => riskInput([row('SPY@arca', Number.NaN)], {}, source)).toThrow('quantity must be a number');
  });

  it('sizes equal-weight holdings at the last close and skips factor-only series', () => {
    const rows = equalWeight(source, { SPY: 'SPY@arca', BTC: 'BTCUSDT@binance' }, 10_000);
    expect(rows.map((r) => [r.instrument, r.quantity, r.assetClass])).toEqual([
      ['BTCUSDT@binance', 99.0099, 'CRYPTO'],
      ['BTCUSDT@bybit', 96.1538, 'CRYPTO'],
      ['TLT@nasdaq', 108.696, 'EQUITY'],
    ]);
  });

  it('loads OMS positions at their venue, by symbol otherwise, and merges repeats', () => {
    const { rows, unmatched } = holdingsFromPositions(
      [
        position('BTCUSDT', 'bybit', 0.25, 104.5),
        position('SPY', 'ibkr', -3, 499),
        position('SPY', 'tradovate', 1, 499),
        position('AAPL', 'ibkr', 5, 190),
        position('TLT', 'ibkr', 0, 91),
      ],
      source,
    );
    expect(rows.map((r) => [r.instrument, r.quantity, r.price, r.assetClass])).toEqual([
      ['BTCUSDT@bybit', 0.25, 104.5, 'EQUITY'],
      ['SPY@arca', -2, 499, 'EQUITY'],
    ]);
    expect(unmatched).toEqual(['AAPL@ibkr']);
  });

  it('leaves out a market held long and short in the same size', () => {
    const { rows } = holdingsFromPositions([position('SPY', 'ibkr', 0.3, 499), position('SPY', 'ibkr', -0.1, 499), position('SPY', 'ibkr', -0.2, 499), position('TLT', 'ibkr', 2, 91)], source);
    expect(rows.map((r) => [r.instrument, r.quantity])).toEqual([['TLT@nasdaq', 2]]);
  });

  it('builds custom scenarios from percentages and basis points', () => {
    const s = customScenario(1, '', { BTC: -30, SPY: null }, 50);
    expect(s).toMatchObject({ id: 'custom_1', kind: 'custom', shocks: { BTC: -0.3 }, rates_bp: 50, name: 'Custom: BTC -30.0%, yields +50 bp' });
    expect(customScenario(2, 'Tech wreck', { QQQ: -25 }, null)).toMatchObject({ name: 'Tech wreck', shocks: { QQQ: -0.25 }, rates_bp: null });
    expect(() => customScenario(3, '', {}, 0)).toThrow('at least one');
  });

  it('parses typed numbers', () => {
    expect(parseField(' 1,250.5 ')).toBe(1250.5);
    expect(parseField('')).toBeNull();
    expect(parseField('abc')).toBeNaN();
  });
});
