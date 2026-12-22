/**
 * The live order book and the rolling tape: the book built from depth changes against the venue's
 * own snapshots at the same update ids, its sequence checks and price steps, the core's
 * reconstruction (`bookSnapshots`) of the emitted rows, and footprints / delta bars from live
 * trades with the aggressor side, through `@quantterminal/quant-node`.
 */

import { deflateRawSync } from 'node:zlib';

import { bookSnapshots, deltaBars, footprint } from '@quantterminal/quant-node';
import { describe, expect, it } from 'vitest';
import { parseBinanceDepth, parseBinanceFrame } from '../src/live/binance.ts';
import { BookState, bookSteps, naturalStep } from '../src/live/book.ts';
import { HYPERLIQUID_L2_LEVELS, parseHyperliquidFrame } from '../src/live/hyperliquid.ts';
import { bookRowToUpdate, LiveTape, msToNs, tradeToTick } from '../src/live/persist.ts';
import type { BookLevel, BookRow, LiveDepth, LiveDepthDiff, LiveEvent, LiveTrade } from '../src/live/types.ts';
import { validateNormalizedTick } from '../src/validation.ts';
import { fixtureFrames, fixtureJson } from './live-helpers.ts';

type Moment = { tsMs: number; rows: number; bids: BookLevel[]; asks: BookLevel[] };

interface DepthAnswer {
  at_ms: number;
  body: unknown;
}

/** REST depth answers of the session: before the first diff, two seconds in, and halfway. */
const depthAnswers = (): LiveDepth[] =>
  fixtureJson<{ depth: DepthAnswer[] }>('binance-btcusdt-rest.json').depth.map((d) => parseBinanceDepth(d.body, 'BTCUSDT', d.at_ms));

/** Requires the core's reconstruction of `rows` to equal the live window at every moment. */
function expectReconstruction(rows: readonly BookRow[], moments: readonly Moment[], tick: number): void {
  const times = rows.map((r) => r.tsMs);
  for (let i = 1; i < times.length; i += 1) expect(times[i]).toBeGreaterThanOrEqual(times[i - 1] as number);
  // A reconstruction at time t applies every row stamped t, so check the moments no later group shares.
  const distinct = moments.filter((c) => c.rows === rows.length || (rows[c.rows] as BookRow).tsMs > c.tsMs);
  expect(distinct.length).toBeGreaterThan(moments.length * 0.7);
  const snaps = bookSnapshots(
    { tsMs: times, side: rows.map((r) => (r.side === 'BID' ? 1 : -1)), price: rows.map((r) => r.price), size: rows.map((r) => r.size), snapshot: rows.map((r) => (r.snapshot ? 1 : 0)) },
    tick,
    distinct.map((c) => c.tsMs),
    25,
  );
  expect(snaps.length).toBe(distinct.length);
  snaps.forEach((s, i) => {
    const want = distinct[i] as Moment;
    expect(s.bids.map((l) => [l.price, l.size])).toEqual(want.bids.map((l) => [l.price, l.size]));
    expect(s.asks.map((l) => [l.price, l.size])).toEqual(want.asks.map((l) => [l.price, l.size]));
  });
}

describe('the Binance book: a REST snapshot and every depth change', () => {
  const frames = fixtureFrames('binance-btcusdt.jsonl');
  const book = new BookState('binance', 'BTCUSDT');
  // The same without `bookTicker`, to compare with the venue's own top 20 at the same update id.
  const depthOnly = new BookState('binance', 'BTCUSDT');
  const tape = new LiveTape({ windowMs: 60 * 60_000 });
  const rows: BookRow[] = [];
  const moments: Moment[] = [];
  const trades: LiveTrade[] = [];
  const answers = depthAnswers();
  let loads = 0;
  let depthChecks = 0;
  let topChecks = 0;
  let crossed = 0;
  let lastSeq = -1;
  const keep = (out: BookRow[]): void => {
    rows.push(...out);
    tape.addBook(out);
    if (out.length > 0) moments.push({ tsMs: (out.at(-1) as BookRow).tsMs, rows: rows.length, ...book.levels(25) });
    const { bid, ask } = book.top();
    if (bid !== null && ask !== null && bid.price >= ask.price) crossed += 1;
  };
  book.expectSnapshot();
  for (const f of frames) {
    for (const e of parseBinanceFrame(f.frame, f.recv_ms)) {
      if (e.kind === 'trade') {
        trades.push(e.trade);
        tape.addTrade(e.trade);
      }
      if (e.kind === 'diff') {
        const { rows: out, need } = book.applyDiff(e.diff);
        keep(out);
        if (need === 'snapshot') {
          keep(book.applyDepth(answers[0] as LiveDepth, 5000).rows);
          depthOnly.applyDepth(answers[0] as LiveDepth, 5000);
          loads += 1;
        }
        expect(depthOnly.applyDiff(e.diff).need).toBeNull();
        lastSeq = e.diff.lastSeq as number;
      }
      if (e.kind === 'depth' && e.depth.seq === lastSeq) {
        expect(depthOnly.levels(20)).toEqual({ bids: e.depth.bids, asks: e.depth.asks });
        depthChecks += 1;
      }
      if (e.kind === 'top') {
        const out = book.applyTop(e.top);
        keep(out);
        if (out.length > 0) {
          expect(book.top()).toEqual({ bid: e.top.bid, ask: e.top.ask });
          topChecks += 1;
        }
      }
    }
  }

  it('equals the venue top 20 at every shared update id, from one snapshot', () => {
    expect(loads).toBe(1);
    expect(depthChecks).toBeGreaterThan(300);
    expect(book.resyncs).toBe(0);
    expect(book.synced).toBe(true);
  });

  it('shows every best bid and ask as quoted and is never crossed', () => {
    expect(topChecks).toBeGreaterThan(300);
    expect(crossed).toBe(0);
  });

  it('still equals the later REST snapshots level for level', () => {
    for (const answer of answers.slice(1)) {
      const again = new BookState('binance', 'BTCUSDT');
      again.applyDepth(answers[0] as LiveDepth, 5000);
      for (const f of frames) for (const e of parseBinanceFrame(f.frame, f.recv_ms)) if (e.kind === 'diff' && (e.diff.lastSeq as number) <= (answer.seq as number)) again.applyDiff(e.diff);
      expect(again.levels(5000)).toEqual({ bids: answer.bids, asks: answer.asks });
    }
  });

  it('learns the price step of the market', () => {
    expect(book.tick).toBe(0.01);
  });

  it('emits rows whose core reconstruction equals the best 25 levels at every update', () => {
    // The best bid and ask before the snapshot, then the snapshot; changes from there on.
    expect(new Set(rows.filter((r) => r.snapshot).map((r) => r.tsMs)).size).toBe(2);
    expectReconstruction(rows, moments, 0.01);
  });

  it('keeps the same rows in the tape', () => {
    const cols = tape.bookColumns();
    expect(cols.tsMs.length).toBe(rows.length);
    expect(Array.from(cols.price)).toEqual(rows.map((r) => r.price));
    expect(tape.currentLevels(25)).toEqual(book.levels(25));
  });

  it('builds footprints and delta bars from live trades with the aggressor side', () => {
    const truth = fixtureJson<{ finals: Record<string, { ts_open: number; volume: number }[]> }>('binance-btcusdt-truth.json');
    const fp = footprint(tape.tradeColumns(), 0.01, { timeframe_ms: 60_000 });
    for (const final of truth.finals['1m'] ?? []) {
      const bar = fp.bars.find((b) => b.ts_open_ms === final.ts_open);
      if (bar === undefined || final.ts_open < (trades[0] as LiveTrade).tsMs) continue;
      const inBar = trades.filter((t) => t.tsMs >= final.ts_open && t.tsMs < final.ts_open + 60_000);
      const buy = inBar.filter((t) => t.side === 'BUY').reduce((s, t) => s + t.size, 0);
      const sell = inBar.filter((t) => t.side === 'SELL').reduce((s, t) => s + t.size, 0);
      expect(bar.buy_volume).toBeCloseTo(buy, 9);
      expect(bar.sell_volume).toBeCloseTo(sell, 9);
      expect(bar.delta).toBeCloseTo(buy - sell, 9);
      // Bars fully inside the session hold every trade of the venue bar.
      if (final.ts_open >= (trades[0] as LiveTrade).tsMs) expect(bar.volume).toBeCloseTo(final.volume, 6);
    }
    const cvd = deltaBars(tape.tradeColumns(), 60_000);
    const signed = trades.reduce((s, t) => s + (t.side === 'BUY' ? t.size : -t.size), 0);
    expect(cvd.close.at(-1) as number).toBeCloseTo(signed, 9);
  });
});

describe('live rows in canonical shapes', () => {
  it('maps trades to valid ticks and book rows to nanosecond updates', () => {
    const frames = fixtureFrames('hyperliquid-btc.jsonl');
    let n = 0;
    for (const f of frames) {
      for (const e of parseHyperliquidFrame(f.frame, f.recv_ms)) {
        if (e.kind !== 'trade') continue;
        const tick = tradeToTick(e.trade);
        expect(validateNormalizedTick(tick)).toEqual([]);
        expect(tick.ts_ns).toBe(BigInt(e.trade.tsMs) * 1_000_000n);
        n += 1;
      }
    }
    expect(n).toBeGreaterThan(500);
    expect(msToNs(1_700_000_000_123.001)).toBe(1_700_000_000_123_001_000n);
    expect(msToNs(1_700_000_000_123.999)).toBe(1_700_000_000_123_999_000n);
    expect(bookRowToUpdate('binance', 'BTCUSDT', { tsMs: 5.5, seq: 3, side: 'ASK', price: 1, size: 0, snapshot: false })).toEqual({ symbol: 'BTCUSDT', venue: 'binance', ts_ns: 5_500_000n, seq: 3, side: 'ASK', price: 1, size: 0, snapshot: false });
  });

  it('ages the tape out and re-seeds the book at the cut', () => {
    const tape = new LiveTape({ windowMs: 1_000 });
    tape.addBook([
      { tsMs: 0, seq: 0, side: 'BID', price: 10, size: 1, snapshot: true },
      { tsMs: 0, seq: 1, side: 'ASK', price: 11, size: 1, snapshot: true },
    ]);
    tape.addBook([{ tsMs: 500, seq: 2, side: 'BID', price: 10, size: 3, snapshot: false }]);
    tape.addBook([{ tsMs: 2_000, seq: 3, side: 'ASK', price: 12, size: 5, snapshot: false }]);
    const cols = tape.bookColumns();
    expect(Array.from(cols.snapshot)).toEqual([1, 1, 0]);
    expect(Array.from(cols.size)).toEqual([3, 1, 5]);
    expect(Array.from(cols.tsMs)).toEqual([500, 500, 2_000]);
    const snaps = bookSnapshots(cols, 1, [2_000], 5);
    expect(snaps[0]?.bids).toEqual([{ price: 10, size: 3 }]);
    expect(snaps[0]?.asks).toEqual([
      { price: 11, size: 1 },
      { price: 12, size: 5 },
    ]);
    const trade = (ts: number): LiveTrade => ({ venue: 'binance', symbol: 'X', tradeId: String(ts), firstSeq: ts, lastSeq: ts, count: 1, tsMs: ts, eventMs: ts, price: 1, size: 1, side: 'BUY' });
    tape.addTrade(trade(100));
    tape.addTrade(trade(1_900));
    expect(Array.from(tape.tradeColumns().tsMs)).toEqual([1_900]);
  });

  it('keeps the newest rows in order once it is full, and visits recent trades newest first', () => {
    const tape = new LiveTape({ windowMs: 1_000_000, maxTrades: 5 });
    for (let i = 1; i <= 12; i += 1) tape.addTrade({ venue: 'binance', symbol: 'X', tradeId: String(i), firstSeq: i, lastSeq: i, count: 1, tsMs: i, eventMs: i, price: i * 10, size: i, side: i % 2 === 0 ? 'BUY' : 'SELL' });
    const cols = tape.tradeColumns();
    expect(Array.from(cols.tsMs)).toEqual([8, 9, 10, 11, 12]);
    expect(Array.from(cols.price)).toEqual([80, 90, 100, 110, 120]);
    expect(Array.from(cols.side)).toEqual([1, -1, 1, -1, 1]);
    const seen: number[][] = [];
    tape.recentTrades(9, (...t) => void seen.push(t));
    expect(seen).toEqual([[12, 120, 12, 1], [11, 110, 11, -1], [10, 100, 10, 1]]);
    let visits = 0;
    tape.recentTrades(0, () => ++visits < 2);
    expect(visits).toBe(2);
  });
});

/** A Binance depth change over the update ids `from..to`. */
const diff = (from: number, to: number, bids: [number, number][], asks: [number, number][] = []): LiveDepthDiff => ({
  venue: 'binance',
  symbol: 'X',
  tsMs: to,
  firstSeq: from,
  lastSeq: to,
  bids: bids.map(([price, size]) => ({ price, size })),
  asks: asks.map(([price, size]) => ({ price, size })),
  removed: null,
});
const snapshot = (seq: number, bids: [number, number][], asks: [number, number][]): LiveDepth => ({
  venue: 'binance',
  symbol: 'X',
  tsMs: seq,
  seq,
  bids: bids.map(([price, size]) => ({ price, size })),
  asks: asks.map(([price, size]) => ({ price, size })),
});
const pairs = (levels: readonly BookLevel[]): [number, number][] => levels.map((l) => [l.price, l.size]);

describe('sequence checks', () => {
  it('replays the changes that arrived while the snapshot was on its way', () => {
    const book = new BookState('binance', 'X');
    book.expectSnapshot();
    expect(book.applyDiff(diff(5, 8, [[9, 1]])).need).toBe('snapshot');
    expect(book.applyDiff(diff(9, 11, [[10, 0], [9.5, 4]])).need).toBe('snapshot');
    expect(book.applyDiff(diff(12, 12, [], [[11, 7]])).need).toBe('snapshot');
    expect(book.synced).toBe(false);
    // Covers the first diff and part of the second.
    const { rows, need } = book.applyDepth(snapshot(10, [[10, 2], [9, 1]], [[11, 3]]), 5000);
    expect(need).toBeNull();
    expect(rows.every((r) => r.snapshot)).toBe(true);
    expect(pairs(book.levels().bids)).toEqual([[9.5, 4], [9, 1]]);
    expect(pairs(book.levels().asks)).toEqual([[11, 7]]);
    expect(book.applyDiff(diff(13, 13, [[9, 0]])).rows).toMatchObject([{ side: 'BID', price: 9, size: 0, snapshot: false }]);
  });

  it('asks for a newer snapshot when one predates the first change', () => {
    const book = new BookState('binance', 'X');
    book.expectSnapshot();
    book.applyDiff(diff(20, 21, [[9, 1]]));
    expect(book.applyDepth(snapshot(18, [[10, 2]], [[11, 3]]), 5000)).toEqual({ rows: [], need: 'snapshot' });
    expect(book.synced).toBe(false);
    expect(book.applyDepth(snapshot(19, [[10, 2]], [[11, 3]]), 5000).need).toBeNull();
    expect(pairs(book.levels().bids)).toEqual([[10, 2], [9, 1]]);
  });

  it('drops the depth when an update is missing and repairs it without a second snapshot in the rows', () => {
    const book = new BookState('binance', 'X');
    book.applyDepth(snapshot(10, [[10, 2]], [[11, 3]]), 5000);
    expect(book.applyDiff(diff(11, 12, [[10, 5]])).need).toBeNull();
    // Update 13 never came.
    expect(book.applyDiff(diff(14, 15, [[9, 1]]))).toEqual({ rows: [], need: 'snapshot' });
    expect(book.synced).toBe(false);
    expect(book.resyncs).toBe(1);
    // What the gap hid: the bid at 10 is gone.
    expect(book.applyDepth(snapshot(13, [[9.5, 6]], [[11, 3]]), 5000).need).toBeNull();
    expect(pairs(book.levels().bids)).toEqual([[9.5, 6], [9, 1]]);
    expect(book.synced).toBe(true);
  });

  it('ignores updates it has already seen', () => {
    const book = new BookState('binance', 'X');
    book.applyDepth(snapshot(10, [[10, 2]], [[11, 3]]), 5000);
    expect(book.applyDiff(diff(8, 10, [[10, 0]]))).toEqual({ rows: [], need: null });
    expect(book.applyTop({ venue: 'binance', symbol: 'X', tsMs: 11, seq: 9, bid: { price: 10.5, size: 1 }, ask: null })).toEqual([]);
    expect(book.applyDepth(snapshot(9, [[8, 1]], [[12, 1]]))).toEqual({ rows: [], need: null });
    expect(book.applyDepth({ ...snapshot(20, [[1, 1]], [[2, 1]]), symbol: 'Y' }).rows).toEqual([]);
    expect(pairs(book.levels().bids)).toEqual([[10, 2]]);
  });

  it('separates consecutive snapshots that would share a timestamp', () => {
    const book = new BookState('binance', 'X');
    const a = book.applyDepth({ ...snapshot(10, [[1, 1]], [[2, 1]]), tsMs: 100 }).rows;
    const b = book.applyDepth({ ...snapshot(11, [[1, 2]], [[2, 2]]), tsMs: 100 }).rows;
    expect((b[0] as BookRow).tsMs).toBeGreaterThan((a[0] as BookRow).tsMs);
  });
});

describe('the best bid and ask over the depth', () => {
  it('covers older depth without changing it', () => {
    const book = new BookState('binance', 'X');
    book.applyDepth(snapshot(10, [[10, 2], [9, 1]], [[11, 3], [12, 4]]), 5000);
    // The ask at 11 was bought and a bid took its place: `bookTicker` says so first.
    const rows = book.applyTop({ venue: 'binance', symbol: 'X', tsMs: 13, seq: 13, bid: { price: 11, size: 0.5 }, ask: { price: 12, size: 4 } });
    expect(rows.map((r) => [r.side, r.price, r.size])).toEqual([['BID', 11, 0.5], ['ASK', 11, 0]]);
    expect(pairs(book.levels().bids)).toEqual([[11, 0.5], [10, 2], [9, 1]]);
    expect(pairs(book.levels().asks)).toEqual([[12, 4]]);
    // A depth change from before the quote leaves the quote on top.
    book.applyDiff(diff(11, 12, [[10, 7]]));
    expect(pairs(book.levels().bids)).toEqual([[11, 0.5], [10, 7], [9, 1]]);
    // One that covers it speaks for itself.
    book.applyDiff(diff(13, 14, [[11, 0.8]], [[11, 0]]));
    expect(book.top()).toEqual({ bid: { price: 11, size: 0.8 }, ask: { price: 12, size: 4 } });
  });

  it('works before the depth arrives and after it is dropped', () => {
    const book = new BookState('binance', 'X');
    expect(book.applyTop({ venue: 'binance', symbol: 'X', tsMs: 1, seq: 1, bid: { price: 1, size: 1 }, ask: { price: 2, size: 1 } }).every((r) => r.snapshot)).toBe(true);
    expect(book.synced).toBe(false);
    book.applyDepth(snapshot(5, [[1, 1], [0.5, 1]], [[2, 1]]), 5000);
    book.clearDepth();
    expect(book.levels()).toEqual({ bids: [{ price: 1, size: 1 }], asks: [{ price: 2, size: 1 }] });
  });
});

describe('the Hyperliquid book: 20 levels and positional changes', () => {
  const frames = fixtureFrames('hyperliquid-btc.jsonl');

  it('equals the l2Book frames of the same moments, with rows the core rebuilds', () => {
    const book = new BookState('hyperliquid', 'BTC');
    const depthOnly = new BookState('hyperliquid', 'BTC');
    const rows: BookRow[] = [];
    const moments: Moment[] = [];
    let checks = 0;
    let diffTs = 0;
    const keep = (out: BookRow[]): void => {
      rows.push(...out);
      if (out.length > 0) moments.push({ tsMs: (out.at(-1) as BookRow).tsMs, rows: rows.length, ...book.levels(25) });
    };
    for (const f of frames) {
      for (const e of parseHyperliquidFrame(f.frame, f.recv_ms)) {
        if (e.kind === 'depth' && e.depth.base === true) {
          keep(book.applyDepth(e.depth, HYPERLIQUID_L2_LEVELS).rows);
          depthOnly.applyDepth(e.depth, HYPERLIQUID_L2_LEVELS);
          diffTs = e.depth.tsMs;
        } else if (e.kind === 'diff') {
          const { rows: out, need } = book.applyDiff(e.diff);
          expect(need).toBeNull();
          keep(out);
          expect(depthOnly.applyDiff(e.diff).need).toBeNull();
          diffTs = e.diff.tsMs;
        } else if (e.kind === 'depth' && e.depth.tsMs === diffTs) {
          expect(depthOnly.levels(5)).toEqual({ bids: e.depth.bids, asks: e.depth.asks });
          expect(depthOnly.depth).toEqual({ bids: 20, asks: 20 });
          checks += 1;
        } else if (e.kind === 'top') {
          const out = book.applyTop(e.top);
          keep(out);
          if (out.length > 0) expect(book.top()).toEqual({ bid: e.top.bid, ask: e.top.ask });
        }
      }
    }
    expect(checks).toBeGreaterThan(300);
    expectReconstruction(rows, moments, 0.01);
  });

  it('reads compressed changes, ignores the one the snapshot already holds, and asks again when positions do not fit', () => {
    const send = (data: unknown): LiveEvent[] => parseHyperliquidFrame(JSON.stringify({ channel: 'l2', data }), 0);
    const packed = (value: unknown): string => deflateRawSync(Buffer.from(JSON.stringify(value))).toString('base64');
    const book = new BookState('hyperliquid', 'BTC');
    const [base] = send({ s: { coin: 'BTC', time: 100, levels: [[{ px: '10', sz: '1', n: 1 }, { px: '9', sz: '2', n: 1 }], [{ px: '11', sz: '3', n: 1 }, { px: '12', sz: '4', n: 2 }]] } });
    if (base?.kind !== 'depth') throw new Error('no snapshot');
    book.applyDepth(base.depth, HYPERLIQUID_L2_LEVELS);
    const apply = (value: unknown) => {
      const [e] = send({ c: packed(value) });
      if (e?.kind !== 'diff') throw new Error('no diff');
      return book.applyDiff(e.diff);
    };
    expect(apply({ c: 'BTC', t: 100, l: [[], []], r: [[0], []] })).toEqual({ rows: [], need: null });
    expect(apply({ c: 'BTC', t: 640, l: [[{ p: '8', s: '6' }], [{ p: '11', s: '9' }]], r: [[0], []] }).need).toBeNull();
    expect(pairs(book.levels().bids)).toEqual([[9, 2], [8, 6]]);
    expect(pairs(book.levels().asks)).toEqual([[11, 9], [12, 4]]);
    expect(apply({ c: 'BTC', t: 1_180, l: [[], []], r: [[7], []] })).toEqual({ rows: [], need: 'snapshot' });
    expect(book.synced).toBe(false);
    // A new subscription starts over.
    expect(book.applyDepth({ ...base.depth, tsMs: 1_200 }, HYPERLIQUID_L2_LEVELS).need).toBeNull();
    expect(book.synced).toBe(true);
    expect(pairs(book.levels().bids)).toEqual([[10, 1], [9, 2]]);
  });
});

describe('price steps for a ladder', () => {
  const book = new BookState('binance', 'X');
  book.applyDepth(snapshot(1, [[99.98, 1], [99.97, 2], [99.91, 3], [99.89, 4], [99.82, 5]], [[100, 1], [100.01, 2], [100.1, 3], [100.11, 4]]), 5);

  it('groups bids down and asks up, and leaves out a step only partly known', () => {
    // Five bids came back for a limit of five: below 99.82 nothing is known, so 99.80 is partial.
    expect(book.reach()).toEqual({ bid: 99.82, ask: null });
    const g = book.grouped(0.1, 10);
    expect(pairs(g.bids)).toEqual([[99.9, 6]]);
    expect(pairs(g.asks)).toEqual([[100, 1], [100.1, 5], [100.2, 4]]);
    expect(pairs(book.grouped(0.1, 2).asks)).toEqual([[100, 1], [100.1, 5]]);
    expect(pairs(book.grouped(0.01, 3).bids)).toEqual([[99.98, 1], [99.97, 2], [99.91, 3]]);
    expect(() => book.grouped(0, 3)).toThrow(RangeError);
  });

  it('offers steps of 1, 2 and 5 ticks that fit the known depth, and picks one that fills rows', () => {
    expect(bookSteps(0.01, 5)).toEqual([0.01, 0.02, 0.05, 0.1, 0.2, 0.5]);
    expect(bookSteps(0.5, 1_000)).toEqual([0.5, 1, 2.5, 5, 10, 25, 50, 100]);
    expect(bookSteps(1e-8, 1e-6)).toEqual([1e-8, 2e-8, 5e-8, 1e-7]);
    expect(bookSteps(0, 1)).toEqual([]);
    expect(naturalStep(book, [0.01, 0.02, 0.05, 0.1])).toBe(0.02);
    expect(naturalStep(new BookState('binance', 'X'), [0.01])).toBe(0.01);
  });

  it('reads the price step of whole and fractional markets', () => {
    const tick = (...prices: number[]): number | null => {
      const b = new BookState('binance', 'X');
      b.applyDepth(snapshot(1, prices.map((p) => [p, 1]), []));
      return b.tick;
    };
    expect(tick(97_000, 96_999, 96_995)).toBe(1);
    expect(tick(97_000.5, 97_001, 97_003.5)).toBe(0.5);
    expect(tick(0.00001234, 0.00001236)).toBe(0.00000002);
    expect(tick()).toBeNull();
  });

  it('knows when the price has moved close to the end of the snapshot', () => {
    const b = new BookState('binance', 'X');
    const levels = Array.from({ length: 10 }, (_, i): [number, number] => [100 - i, 1]);
    b.applyDepth(snapshot(1, levels, [[101, 1]]), 10);
    expect(b.thin).toBe(false);
    // Changes below the snapshot are not shown: they would read as a thin book.
    b.applyDiff(diff(2, 2, [[80, 5]]));
    expect(b.depth.bids).toBe(10);
    b.applyDiff(diff(3, 3, levels.slice(0, 9).map(([p]) => [p, 0])));
    expect(b.thin).toBe(true);
  });
});
