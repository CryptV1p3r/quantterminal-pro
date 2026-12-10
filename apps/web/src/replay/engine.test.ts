import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { ReplayEngine, barPath, buildTicks, checkOrder, playbackSteps, simulate, tradesByBar, type PlacedOrder } from './engine.ts';

const T0 = Date.UTC(2026, 0, 5);
function bar(i: number, open: number, high: number, low: number, close: number): NormalizedBar {
  return {
    symbol: 'X',
    venue: 'v',
    asset_class: 'CRYPTO',
    timeframe: '1m',
    ts_open: T0 + i * 60_000,
    open,
    high,
    low,
    close,
    volume: 40,
    quote_volume: 40 * close,
    trades_count: 8,
  };
}

// Bar 0 is history; the replay starts at bar 1.
const BARS = [
  bar(0, 100, 101, 99, 100),
  bar(1, 100, 104, 99, 103), // path 100 99 104 103
  bar(2, 103, 103.5, 98, 99), // path 103 103.5 98 99
  bar(3, 97, 101, 96, 100), // gaps down to 97; path 97 96 101 100
  bar(4, 100, 106, 99.5, 105), // path 100 99.5 106 105
];

describe('tick paths', () => {
  it('visits the nearer extreme first', () => {
    expect(barPath({ open: 100, high: 104, low: 99, close: 103 })).toEqual([100, 99, 104, 103]);
    expect(barPath({ open: 103, high: 103.5, low: 98, close: 99 })).toEqual([103, 103.5, 98, 99]);
    expect(barPath({ open: 10, high: 11, low: 9, close: 10.5 })).toEqual([10, 9, 11, 10.5]);
    expect(barPath({ open: 10, high: 11, low: 9, close: 9.5 })).toEqual([10, 11, 9, 9.5]);
  });

  it('uses recorded trades where the lake has them', () => {
    const recorded = tradesByBar(BARS, [
      { time: T0 + 60_000 + 1_000, price: 100.5, size: 2 },
      { time: T0 + 60_000 + 30_000, price: 102, size: 3 },
      { time: T0 + 10 * 60_000, price: 1, size: 1 },
    ]);
    expect([...recorded.keys()]).toEqual([1]);
    const ticks = buildTicks(BARS, 1, recorded);
    expect(ticks.slice(0, 3).map((t) => [t.price, t.bar, t.opens])).toEqual([
      [100.5, 1, true],
      [102, 1, false],
      [103, 2, true],
    ]);
    expect(ticks).toHaveLength(2 + 4 * 3);
  });
});

describe('replay stepping', () => {
  it('reveals whole bars in bar mode and forming bars in tick mode', () => {
    const replay = new ReplayEngine(BARS, 1);
    expect(replay.snapshot().bars).toHaveLength(1);
    expect(replay.stepForward()).toBe(true);
    const one = replay.snapshot();
    expect(one.bars).toHaveLength(2);
    expect(one.bars[1]).toBe(BARS[1]);
    expect(one.price).toBe(103);
    replay.mode = 'tick';
    replay.stepForward();
    replay.stepForward();
    const forming = replay.snapshot().bars[2];
    expect(forming).toMatchObject({ open: 103, high: 103.5, low: 103, close: 103.5, volume: 20 });
    replay.mode = 'bar';
    replay.stepForward();
    expect(replay.snapshot().bars[2]).toBe(BARS[2]);
    replay.stepBack();
    expect(replay.snapshot().barsRevealed).toBe(1);
    expect(replay.seekBars(4)).toBe(true);
    expect(replay.snapshot().done).toBe(true);
    expect(replay.stepForward()).toBe(false);
    expect(() => new ReplayEngine(BARS, 0)).toThrow(RangeError);
  });

  it('carries fractional steps between frames', () => {
    let carry = 0;
    let steps = 0;
    for (let frame = 0; frame < 60; frame += 1) {
      const out = playbackSteps(carry, 1000 / 60, 0.5);
      carry = out.carry;
      steps += out.steps;
    }
    expect(steps).toBe(0);
    expect(carry).toBeCloseTo(0.5);
    expect(playbackSteps(0, 1000, 100).steps).toBe(100);
    expect(playbackSteps(0, 1000, 1000).steps).toBe(100);
  });
});

describe('paper orders', () => {
  const ticks = buildTicks(BARS, 1);
  const costs = { feeRate: 0, slippageBps: 0 };
  const order = (o: Partial<PlacedOrder> & Pick<PlacedOrder, 'id' | 'side' | 'type'>): PlacedOrder => ({ qty: 1, placedAt: 0, ...o });

  it('fills market orders on the next tick and limits at the limit when crossed', () => {
    const { fills, account } = simulate(
      ticks,
      8,
      [
        order({ id: 'm', side: 'BUY', type: 'market' }),
        order({ id: 'l', side: 'BUY', type: 'limit', price: 98.5 }),
        order({ id: 'x', side: 'BUY', type: 'limit', price: 101 }),
      ],
      costs,
      1000,
    );
    // `x` is marketable (the last price is 100) and fills on the next tick at 100; `l` is crossed
    // between 103.5 and 98 inside bar 2 and fills at its limit.
    expect(fills.map((f) => [f.orderId, f.price, f.tick])).toEqual([
      ['m', 100, 0],
      ['x', 100, 0],
      ['l', 98.5, 6],
    ]);
    expect(account.netQty).toBe(3);
    expect(account.avgPrice).toBe(99.5);
    expect(account.unrealizedPnl).toBeCloseTo((99 - 99.5) * 3);
  });

  it('fills through gaps at the gap price and adds slippage to stops', () => {
    const placed = [order({ id: 's', side: 'SELL', type: 'stop', price: 98.5, placedAt: 4 }), order({ id: 'l', side: 'BUY', type: 'limit', price: 97.5, placedAt: 8 })];
    const { fills } = simulate(ticks, 12, placed, { feeRate: 0.001, slippageBps: 10 }, 1000);
    // The sell stop is crossed between 103.5 and 98 (fills at 98.5 less slippage); the buy limit at
    // 97.5 is reached by the gap open at 97 (fills at 97, better than the limit).
    expect(fills[0]?.price).toBeCloseTo(98.5 * 0.999);
    expect(fills[1]?.price).toBe(97);
    expect(fills[1]?.fee).toBeCloseTo(0.097);
  });

  it('runs brackets as one-cancels-other exits that only reduce', () => {
    const placed = [order({ id: 'b', side: 'BUY', type: 'market', takeProfit: 105, stopLoss: 97.5, placedAt: 4 })];
    const { fills, views, account } = simulate(ticks, 16, placed, costs, 1000);
    // Entry at 103 (the open of bar 2). Bar 2 only reaches 98, above the stop; bar 3 opens at 97,
    // below it, so the stop fills at the gap price and the take profit is cancelled.
    expect(fills.map((f) => [f.role, f.price])).toEqual([
      ['entry', 103],
      ['stop_loss', 97],
    ]);
    expect(views[0]?.exits.map((e) => [e.role, e.state])).toEqual([
      ['take_profit', 'cancelled'],
      ['stop_loss', 'filled'],
    ]);
    expect(account.netQty).toBe(0);
    expect(account.realizedPnl).toBe(-6);
    expect(account.equity).toBe(994);
  });

  it('rejects malformed orders', () => {
    expect(checkOrder({ side: 'BUY', type: 'limit', qty: 1 }, 100)).toMatch(/need a price/);
    expect(checkOrder({ side: 'BUY', type: 'market', qty: 0 }, 100)).toMatch(/positive/);
    expect(checkOrder({ side: 'BUY', type: 'market', qty: 1, takeProfit: 99 }, 100)).toMatch(/above/);
    expect(checkOrder({ side: 'SELL', type: 'market', qty: 1, stopLoss: 99 }, 100)).toMatch(/above/);
    expect(checkOrder({ side: 'SELL', type: 'limit', qty: 1, price: 101, takeProfit: 99, stopLoss: 102 }, 100)).toBeNull();
  });

  it('undoes later orders when stepping back and replays identically', () => {
    const replay = new ReplayEngine(BARS, 1, { mode: 'tick' });
    replay.stepForward();
    const first = replay.place({ side: 'BUY', type: 'market', qty: 2 });
    for (let i = 0; i < 5; i += 1) replay.stepForward();
    const second = replay.place({ side: 'SELL', type: 'limit', qty: 2, price: 120 });
    expect(replay.cancel(second)).toBe(true);
    replay.stepForward();
    const forward = replay.snapshot();
    expect(forward.orders.map((o) => [o.order.id, o.state])).toEqual([
      [first, 'filled'],
      [second, 'cancelled'],
    ]);
    replay.stepBack();
    expect(replay.snapshot().orders.map((o) => o.state)).toEqual(['filled', 'cancelled']);
    replay.stepBack();
    expect(replay.snapshot().orders.map((o) => o.order.id)).toEqual([first]);
    replay.stepBack();
    replay.stepBack();
    replay.stepBack();
    replay.stepBack();
    expect(replay.snapshot().orders.map((o) => o.state)).toEqual(['working']);
    expect(replay.snapshot().fills).toEqual([]);
    for (let i = 0; i < 6; i += 1) replay.stepForward();
    expect(replay.snapshot().fills).toEqual(forward.fills.filter((f) => f.orderId === first));
    expect(replay.cancel(first)).toBe(false);
    expect(() => replay.place({ side: 'BUY', type: 'stop', qty: 1 })).toThrow(/need a price/);
  });
});
