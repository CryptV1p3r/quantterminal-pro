import { describe, expect, it } from 'vitest';

import { PALETTE } from '../ui/palette.ts';
import {
  amountText,
  dragLines,
  entryTypeAt,
  executionSymbol,
  fillMarkers,
  linesOf,
  moveProblem,
  moveRequest,
  newsOf,
  placedText,
  profitText,
  shareAt,
  shownLines,
  stopEntryLimit,
  tradesOn,
  withBracket,
  withFills,
  worthAt,
  type BracketRow,
  type FillRow,
  type OrderLine,
} from './orders.ts';

type Patch = Partial<Omit<BracketRow, 'order'>> & { order?: Partial<BracketRow['order']> };

function bracket({ order, ...rest }: Patch = {}): BracketRow {
  return {
    order: {
      order_id: 'b1',
      account_id: 'paper',
      venue: 'paper',
      symbol: 'BTC-USDT',
      side: 'BUY',
      entry_type: 'LIMIT',
      entry_price: 100,
      qty: 2,
      take_profit_legs: [
        { leg_id: 't1', target_price: 110, qty_fraction: 0.5, status: 'PENDING' },
        { leg_id: 't2', target_price: 120, qty_fraction: 0.5, status: 'PENDING' },
      ],
      stop_loss_leg: { stop_price: 95, status: 'PENDING' },
      ...order,
    },
    state: 'ENTRY_SUBMITTED',
    terminal: false,
    position: 0,
    entry_avg: null,
    realized_pnl: 0,
    last_price: null,
    updated_at: 1,
    ...rest,
  };
}

const long = (patch: Patch = {}) => bracket({ state: 'BRACKETS_ACTIVE', position: 2, entry_avg: 101, ...patch });
const lineOf = (b: BracketRow, part: OrderLine['part']): OrderLine => {
  const line = linesOf(b).find((l) => l.part === part);
  if (line === undefined) throw new Error(`no ${part}`);
  return line;
};

describe('which chart an order belongs to', () => {
  it('spells symbols as the paper venue does', () => {
    expect(executionSymbol('BTCUSDT@binance')).toBe('BTC-USDT');
    expect(executionSymbol('BTC@hyperliquid')).toBe('BTC-PERP');
    expect(executionSymbol('xyz:SP500@hyperliquid')).toBe('xyz:SP500-PERP');
    expect(executionSymbol('AAPL@nasdaq')).toBe('AAPL');
    expect(executionSymbol(null)).toBe('');
  });

  it('finds the market behind every spelling', () => {
    const on = (symbol: string, venue: string, instrument: string | null) => tradesOn({ symbol, venue }, instrument);
    expect(on('BTC-USDT', 'paper', 'BTCUSDT@binance')).toBe(true);
    expect(on('BTC/USDT', 'binance', 'BTCUSDT@binance')).toBe(true);
    expect(on('BTC/USDT:USDT', 'binanceusdm', 'BTCUSDT@binance')).toBe(true);
    expect(on('BTC-PERP', 'paper', 'BTC@hyperliquid')).toBe(true);
    expect(on('BTC-USD', 'hyperliquid', 'BTC@hyperliquid')).toBe(true);
    expect(on('xyz:SP500-PERP', 'paper', 'xyz:SP500@hyperliquid')).toBe(true);
    expect(on('ETH-USDT', 'paper', 'BTCUSDT@binance')).toBe(false);
    expect(on('BTC-PERP', 'paper', 'BTCUSDT@binance')).toBe(false);
    expect(on('BTC-USDT', 'paper', null)).toBe(false);
  });
});

describe('linesOf', () => {
  it('draws the entry, the targets and the stop of a waiting order', () => {
    expect(linesOf(bracket()).map((l) => [l.id, l.price, l.qty, l.name, l.movable, l.closes])).toEqual([
      ['b1:entry', 100, 2, 'Buy limit', true, 'cancel'],
      ['b1:target:t1', 110, 1, 'Target 1', true, null],
      ['b1:target:t2', 120, 1, 'Target 2', true, null],
      ['b1:stop', 95, 2, 'Stop', true, null],
    ]);
  });

  it('draws the position at its average price once the entry has filled', () => {
    const lines = linesOf(long());
    expect(lines.map((l) => l.part)).toEqual(['position', 'target', 'target', 'stop']);
    expect(lines[0]).toMatchObject({ price: 101, name: 'Long', movable: false, closes: 'flatten' });
  });

  it('shows what is left of an entry that filled in part', () => {
    const entry = { slot: 'entry', role: 'ENTRY', status: 'PARTIALLY_FILLED', qty: 2, filled_qty: 0.5, avg_fill_price: 100, reason: null };
    const lines = linesOf(bracket({ position: 0.5, entry_avg: 100, orders: [entry] }));
    expect(lines.slice(0, 2)).toMatchObject([
      { part: 'entry', qty: 1.5, movable: false },
      { part: 'position', qty: 0.5 },
    ]);
  });

  it('leaves out targets that filled, and brackets that ended', () => {
    const done = long({ position: 1 });
    done.order.take_profit_legs[0]!.status = 'FILLED';
    expect(linesOf(done).map((l) => l.id)).toEqual(['b1:position', 'b1:target:t2', 'b1:stop']);
    expect(linesOf(long({ terminal: true }))).toEqual([]);
  });

  it('says what each line is worth', () => {
    const lines = linesOf(long());
    expect(lines.map((l) => worthAt(l, l.price))).toEqual([0, 9, 19, -12]);
    expect(worthAt(lineOf(bracket(), 'entry'), 100)).toBeNull();
    const short = long({ position: -2, order: { side: 'SELL', stop_loss_leg: { stop_price: 105, status: 'ACTIVE' } } });
    expect(worthAt(lineOf(short, 'stop'), 105)).toBe(-8);
    expect(lineOf(short, 'position')).toMatchObject({ qty: 2, name: 'Short' });
  });
});

describe('dragging', () => {
  it('takes the stop and the targets along with the entry', () => {
    const lines = linesOf(bracket());
    const moved = dragLines(lines, lines[0]!, 98);
    expect(moved.map((l) => l.price)).toEqual([98, 108, 118, 93]);
    expect(moved.map((l) => worthAt(l, l.price))).toEqual(lines.map((l) => worthAt(l, l.price)));
  });

  it('moves a stop or a target alone, and no other bracket', () => {
    const other = linesOf(bracket({ order: { order_id: 'b2' } }));
    const lines = [...linesOf(bracket()), ...other];
    expect(dragLines(lines, lineOf(bracket(), 'stop'), 90).map((l) => l.price)).toEqual([100, 110, 120, 90, 100, 110, 120, 95]);
  });

  it('refuses places where the order would trade at once', () => {
    const lines = linesOf(bracket());
    const entry = lines[0]!;
    expect(moveProblem(entry, 99, 105, lines)).toBeNull();
    expect(moveProblem(entry, 105, 105, lines)).toMatch(/Keep it below the price/);
    const stop = { ...entry, entryType: 'STOP_LIMIT' };
    expect(moveProblem(stop, 106, 105, lines)).toBeNull();
    expect(moveProblem(stop, 104, 105, lines)).toMatch(/Keep it above the price/);
  });

  it('keeps the exits on their sides', () => {
    const waiting = linesOf(bracket());
    expect(moveProblem(lineOf(bracket(), 'stop'), 100, 105, waiting)).toMatch(/below the entry/);
    expect(moveProblem(lineOf(bracket(), 'target'), 99, 105, waiting)).toMatch(/above the entry/);
    const open = linesOf(long());
    // With the position open the stop may lock in a gain, as long as the market has not passed it.
    expect(moveProblem(lineOf(long(), 'stop'), 103, 105, open)).toBeNull();
    expect(moveProblem(lineOf(long(), 'stop'), 105, 105, open)).toMatch(/close the position at once/);
    const short = long({ position: -2, order: { side: 'SELL', stop_loss_leg: { stop_price: 105, status: 'ACTIVE' } } });
    expect(moveProblem(lineOf(short, 'stop'), 104, 103, linesOf(short))).toBeNull();
    expect(moveProblem(lineOf(short, 'stop'), 102, 103, linesOf(short))).toMatch(/Keep it above the price/);
  });

  it('asks the OMS for the change', () => {
    expect(moveRequest(lineOf(bracket(), 'entry'), 98)).toEqual({ path: '/v1/brackets/b1/entry', body: { entry_price: 98, shift_exits: true } });
    expect(moveRequest(lineOf(bracket(), 'stop'), 94)).toEqual({ path: '/v1/brackets/b1/stop', body: { stop_price: 94 } });
    expect(moveRequest(lineOf(bracket(), 'target'), 111)).toEqual({ path: '/v1/brackets/b1/targets/t1', body: { target_price: 111 } });
  });
});

describe('orders from the chart', () => {
  it('waits as a limit on one side of the market and as a stop on the other', () => {
    expect([entryTypeAt('BUY', 99, 100), entryTypeAt('BUY', 101, 100), entryTypeAt('SELL', 101, 100), entryTypeAt('SELL', 99, 100)]).toEqual(['LIMIT', 'STOP_LIMIT', 'LIMIT', 'STOP_LIMIT']);
    expect(entryTypeAt('BUY', 99, null)).toBe('LIMIT');
  });

  it('lets a stop entry trade a little past its price', () => {
    expect(stopEntryLimit('BUY', 45_000)).toBe(45_045);
    expect(stopEntryLimit('SELL', 45_000)).toBe(44_955);
    expect(stopEntryLimit('SELL', -37.63)).toBe(-37.66763);
  });

  it('says what became of an order', () => {
    expect(placedText(bracket())).toBe('Waiting to buy 2 BTC-USDT at 100.00');
    expect(placedText(long())).toBe('Bought 2 BTC-USDT at 101.00');
    expect(placedText(bracket({ state: 'REJECTED', terminal: true, close_reason: 'entry rejected: no market data' }))).toBe('Refused: no market data');
  });
});

describe('newsOf', () => {
  it('tells of fills, targets and the end', () => {
    expect(newsOf(undefined, bracket())).toBeNull();
    expect(newsOf(bracket(), bracket({ updated_at: 2 }))).toBeNull();
    expect(newsOf(bracket(), long())).toBe('Bought 2 BTC-USDT at 101.00');
    const hit = long({ position: 1, realized_pnl: 9 });
    hit.order.take_profit_legs[0]!.status = 'FILLED';
    expect(newsOf(long(), hit)).toBe('Long BTC-USDT reached target 1 at 110.00, +9.00 so far');
    expect(newsOf(long(), long({ terminal: true, state: 'CLOSED', close_reason: 'stopped out', realized_pnl: -12 }))).toBe('Long BTC-USDT closed at its stop, −12.00');
    expect(newsOf(bracket(), bracket({ terminal: true, state: 'CLOSED', close_reason: 'cancelled before any fill' }))).toBe('BTC-USDT order cancelled');
    expect(newsOf(bracket(), bracket({ terminal: true, state: 'REJECTED', close_reason: 'entry rejected: too small' }))).toBe('BTC-USDT order refused: too small');
  });
});

describe('withBracket', () => {
  it('takes the newer of two and drops what ended', () => {
    const [old, fresh] = [bracket({ updated_at: 1 }), bracket({ updated_at: 5, realized_pnl: 3 })];
    expect(withBracket([], old)).toEqual([old]);
    expect(withBracket([old], fresh)).toEqual([fresh]);
    expect(withBracket([fresh], old)).toEqual([fresh]);
    expect(withBracket([fresh], bracket({ updated_at: 6, terminal: true }))).toEqual([]);
    expect(withBracket([], bracket({ terminal: true }))).toEqual([]);
  });
});

it('writes amounts with the decimals they need', () => {
  expect([12.5, -0.0042, 0, 1234.5].map(amountText)).toEqual(['+12.50', '−0.0042', '0.00', '+1,234.50']);
});

const line = (part: OrderLine['part']) => lineOf(long(), part);

describe('what a tag says a line is worth', () => {
  it('counts money with the quantity and percent from the entry', () => {
    expect(profitText(line('position'), 103.02, 'money')).toBe('+4.04');
    expect(profitText(line('position'), 103.02, 'percent')).toBe('+2.00%');
    expect(profitText(line('position'), 98.98, 'both')).toBe('−4.04 (−2.00%)');
    expect(profitText(line('position'), 103.02, 'none')).toBeNull();
  });

  it('gains for a short when the price falls, also below zero', () => {
    const short = lineOf(long({ order: { side: 'SELL' }, position: -2 }), 'position');
    expect(profitText(short, 99.99, 'percent')).toBe('+1.00%');
    expect(shareAt({ part: 'position', side: 'BUY', from: -40 }, -30)).toBe(0.25);
    expect(shareAt({ part: 'position', side: 'BUY', from: 0 }, 5)).toBeNull();
    expect(profitText({ ...line('position'), from: 0 }, 5, 'percent')).toBe('+10.00');
  });

  it('says nothing about an entry', () => expect(profitText(lineOf(bracket(), 'entry'), 105, 'both')).toBeNull());
});

describe('hiding orders and positions', () => {
  const open = linesOf(long({ order: { order_id: 'open' } }));
  const waiting = linesOf(bracket({ order: { order_id: 'waits' } }));
  const ids = (lines: readonly OrderLine[]) => [...new Set(lines.map((l) => l.bracket))];

  it('keeps the stop and targets with what they protect', () => {
    const all = [...open, ...waiting];
    expect(shownLines(all, { orders: true, positions: true })).toBe(all);
    expect(ids(shownLines(all, { orders: false, positions: true }))).toEqual(['open']);
    expect(ids(shownLines(all, { orders: true, positions: false }))).toEqual(['waits']);
    expect(shownLines(all, { orders: false, positions: false })).toEqual([]);
  });

  it('shows what is left of an entry with the orders, the part that filled with the positions', () => {
    const partly = linesOf(long({ position: 1, orders: [{ slot: 'entry', role: 'ENTRY', status: 'PARTIALLY_FILLED', qty: 2, filled_qty: 1, avg_fill_price: 101, reason: null }] }));
    expect(shownLines(partly, { orders: true, positions: false }).map((l) => l.part)).toEqual(['entry']);
    expect(shownLines(partly, { orders: false, positions: true }).map((l) => l.part)).not.toContain('entry');
  });
});

describe('fills on a chart', () => {
  const fill = (trade: string, patch: Partial<FillRow> = {}): FillRow => ({ order_id: 'b1', trade_id: trade, role: 'ENTRY', venue: 'paper', symbol: 'BTC-USDT', side: 'BUY', qty: 1, price: 100, fee: 0, ts: 60_000, ...patch });

  it('takes in each trade once, newest first', () => {
    const known = withFills([], [fill('a')]);
    expect(withFills(known, [fill('a')])).toBe(known);
    expect(withFills(known, [fill('b', { ts: 90_000 }), fill('a')]).map((f) => f.trade_id)).toEqual(['b', 'a']);
    // Two venues may count their trades alike.
    expect(withFills(known, [fill('a', { venue: 'binance' })])).toHaveLength(2);
  });

  it('joins the pieces of one order into one arrow at their average price', () => {
    const marks = fillMarkers([fill('b', { ts: 61_000, price: 103, qty: 3 }), fill('a')], 'BTCUSDT@binance', 60_000, true);
    expect(marks).toEqual([{ time: 60_000, position: 'belowBar', shape: 'arrowUp', color: PALETTE.up, text: '4 at 102.25' }]);
  });

  it('points down where something was sold and leaves the words out when asked', () => {
    const [mark] = fillMarkers([fill('c', { role: 'STOP', side: 'SELL' })], 'BTCUSDT@binance', 60_000, false);
    expect(mark).toEqual({ time: 60_000, position: 'aboveBar', shape: 'arrowDown', color: PALETTE.down });
  });

  it('keeps later pieces, other orders and other markets apart', () => {
    const fills = [fill('a'), fill('b', { ts: 120_000 }), fill('c', { order_id: 'b2' }), fill('d', { symbol: 'ETH-USDT' })];
    expect(fillMarkers(fills, 'BTCUSDT@binance', 60_000, true).map((m) => m.time)).toEqual([60_000, 60_000, 120_000]);
    expect(fillMarkers(fills, null, 60_000, true)).toEqual([]);
  });
});
