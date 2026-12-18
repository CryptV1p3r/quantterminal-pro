/**
 * Live order book rows and the rolling tape: book state against the venue frames, the core's
 * book reconstruction (`bookSnapshots`) on the emitted rows, and footprints / delta bars from
 * live trades with the aggressor side, through `@quantterminal/quant-node`.
 */

import { bookSnapshots, deltaBars, footprint } from '@quantterminal/quant-node';
import { describe, expect, it } from 'vitest';
import { parseBinanceFrame } from '../src/live/binance.ts';
import { BookState } from '../src/live/book.ts';
import { parseHyperliquidFrame } from '../src/live/hyperliquid.ts';
import { bookRowToUpdate, LiveTape, msToNs, tradeToTick } from '../src/live/persist.ts';
import type { BookLevel, BookRow, LiveTrade } from '../src/live/types.ts';
import { validateNormalizedTick } from '../src/validation.ts';
import { fixtureFrames, fixtureJson } from './live-helpers.ts';

function positive(levels: BookLevel[]): BookLevel[] {
  return levels.filter((l) => l.size > 0);
}

describe('book state from the Binance session', () => {
  const frames = fixtureFrames('binance-btcusdt.jsonl');
  const book = new BookState('binance', 'BTCUSDT');
  const tape = new LiveTape({ windowMs: 60 * 60_000 });
  const rows: BookRow[] = [];
  const checkpoints: { tsMs: number; rows: number; bids: BookLevel[]; asks: BookLevel[] }[] = [];
  const trades: LiveTrade[] = [];
  let depthChecks = 0;
  let topChecks = 0;
  for (const f of frames) {
    for (const e of parseBinanceFrame(f.frame, f.recv_ms)) {
      if (e.kind === 'trade') {
        trades.push(e.trade);
        tape.addTrade(e.trade);
      }
      if (e.kind === 'depth') {
        const out = book.applyDepth(e.depth);
        rows.push(...out);
        tape.addBook(out);
        if (out.length > 0 && out.every((r) => r.snapshot)) {
          expect(book.levels(20)).toEqual({ bids: positive(e.depth.bids), asks: positive(e.depth.asks) });
          depthChecks += 1;
        }
        if (out.length > 0) checkpoints.push({ tsMs: (out.at(-1) as BookRow).tsMs, rows: rows.length, ...book.levels(20) });
      }
      if (e.kind === 'top') {
        const out = book.applyTop(e.top);
        rows.push(...out);
        tape.addBook(out);
        if (out.length > 0) {
          expect(book.top()).toEqual({ bid: e.top.bid, ask: e.top.ask });
          topChecks += 1;
          checkpoints.push({ tsMs: (out.at(-1) as BookRow).tsMs, rows: rows.length, ...book.levels(20) });
        }
      }
    }
  }

  it('matches every depth snapshot and best bid/ask update', () => {
    expect(depthChecks).toBeGreaterThan(300);
    expect(topChecks).toBeGreaterThan(300);
  });

  it('emits rows whose core reconstruction equals the live book at every update', () => {
    const times = rows.map((r) => r.tsMs);
    for (let i = 1; i < times.length; i += 1) expect(times[i]).toBeGreaterThanOrEqual(times[i - 1] as number);
    // A reconstruction at time t applies every row stamped t, so check the moments no later
    // group shares.
    const distinct = checkpoints.filter((c) => c.rows === rows.length || (rows[c.rows] as BookRow).tsMs > c.tsMs);
    expect(distinct.length).toBeGreaterThan(checkpoints.length * 0.8);
    const snaps = bookSnapshots(
      { tsMs: times, side: rows.map((r) => (r.side === 'BID' ? 1 : -1)), price: rows.map((r) => r.price), size: rows.map((r) => r.size), snapshot: rows.map((r) => (r.snapshot ? 1 : 0)) },
      0.01,
      distinct.map((c) => c.tsMs),
      20,
    );
    expect(snaps.length).toBe(distinct.length);
    snaps.forEach((s, i) => {
      const want = distinct[i] as { bids: BookLevel[]; asks: BookLevel[] };
      expect(s.bids.map((l) => [l.price, l.size])).toEqual(want.bids.map((l) => [l.price, l.size]));
      expect(s.asks.map((l) => [l.price, l.size])).toEqual(want.asks.map((l) => [l.price, l.size]));
    });
  });

  it('keeps the same rows in the tape', () => {
    const cols = tape.bookColumns();
    expect(cols.tsMs.length).toBe(rows.length);
    expect(Array.from(cols.price)).toEqual(rows.map((r) => r.price));
    expect(tape.currentLevels(20)).toEqual(book.levels(20));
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

  it('separates consecutive snapshots that would share a timestamp and drops stale updates', () => {
    const book = new BookState('binance', 'X');
    const a = book.applyDepth({ venue: 'binance', symbol: 'X', tsMs: 100, seq: 10, bids: [{ price: 1, size: 1 }], asks: [{ price: 2, size: 1 }] });
    const b = book.applyDepth({ venue: 'binance', symbol: 'X', tsMs: 100, seq: 11, bids: [{ price: 1, size: 2 }], asks: [{ price: 2, size: 2 }] });
    expect((b[0] as BookRow).tsMs).toBeGreaterThan((a[0] as BookRow).tsMs);
    expect(book.applyDepth({ venue: 'binance', symbol: 'X', tsMs: 101, seq: 11, bids: [{ price: 5, size: 1 }], asks: [] })).toEqual([]);
    expect(book.applyTop({ venue: 'binance', symbol: 'X', tsMs: 102, seq: 9, bid: { price: 1.5, size: 1 }, ask: null })).toEqual([]);
    // A best bid above the old asks removes them.
    const rows = book.applyTop({ venue: 'binance', symbol: 'X', tsMs: 103, seq: 12, bid: { price: 2, size: 4 }, ask: { price: 3, size: 1 } });
    expect(rows.filter((r) => r.size === 0).map((r) => [r.side, r.price])).toEqual([['ASK', 2]]);
    expect(book.levels()).toEqual({ bids: [{ price: 2, size: 4 }, { price: 1, size: 2 }], asks: [{ price: 3, size: 1 }] });
    // A snapshot older than the latest best bid/ask gets it re-applied.
    const again = book.applyDepth({ venue: 'binance', symbol: 'X', tsMs: 104, seq: 13, bids: [{ price: 1, size: 9 }], asks: [{ price: 4, size: 1 }] });
    expect(again.every((r) => r.snapshot)).toBe(true);
    const later = book.applyTop({ venue: 'binance', symbol: 'X', tsMs: 105, seq: 15, bid: { price: 1.5, size: 1 }, ask: { price: 4, size: 1 } });
    const stale = book.applyDepth({ venue: 'binance', symbol: 'X', tsMs: 106, seq: 14, bids: [{ price: 1, size: 9 }], asks: [{ price: 4, size: 2 }] });
    expect(later.length).toBeGreaterThan(0);
    expect(stale.some((r) => !r.snapshot && r.price === 1.5)).toBe(true);
    expect(book.top()).toEqual({ bid: { price: 1.5, size: 1 }, ask: { price: 4, size: 1 } });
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
});
