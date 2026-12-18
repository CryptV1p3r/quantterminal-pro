/**
 * Tick-to-candle aggregation and bar-close reconciliation, replayed over the venue sessions in
 * `fixtures/live` and checked against the ground truth `scripts/reference/live_fixtures.py`
 * computes from every simulated trade, plus focused cases.
 */

import { describe, expect, it } from 'vitest';
import type { NormalizedBar } from '../src/primitives.ts';
import { parseBinanceFrame, parseBinanceKlines, parseBinanceTime } from '../src/live/binance.ts';
import { CandleBuilder, type BarUpdate } from '../src/live/candles.ts';
import { HYPERLIQUID_CLOCK_SLACK_MS } from '../src/live/backfill.ts';
import { parseHyperliquidCandles, parseHyperliquidFrame } from '../src/live/hyperliquid.ts';
import { bucketOpenFrom, nextBucketOpen, previousBucketOpen } from '../src/live/timeframes.ts';
import type { LiveKline, LiveTrade } from '../src/live/types.ts';
import { fixtureFrames, fixtureJson } from './live-helpers.ts';

interface TruthBar {
  ts_open: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume: number;
  trades_count: number;
}

interface BinanceTruth {
  finals: Record<string, TruthBar[]>;
  checkpoints: { after: number; bars: Record<string, { bar: TruthBar; prices_only: boolean } | null> }[];
}

interface RestPage {
  sent_ms: number;
  recv_ms: number;
  rows: unknown[];
}

function close(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

function expectBar(actual: NormalizedBar, expected: TruthBar, options: { quote?: boolean; volume?: boolean; label?: string } = {}): void {
  const at = options.label === undefined ? '' : ` (${options.label})`;
  expect(actual.ts_open, `ts_open${at}`).toBe(expected.ts_open);
  expect([actual.open, actual.high, actual.low, actual.close], `prices${at}`).toEqual([expected.open, expected.high, expected.low, expected.close]);
  if (options.volume ?? true) {
    expect(close(actual.volume, expected.volume), `volume ${actual.volume} vs ${expected.volume}${at}`).toBe(true);
    expect(actual.trades_count, `trades${at}`).toBe(expected.trades_count);
    if (options.quote ?? true) expect(close(actual.quote_volume, expected.quote_volume), `quote ${actual.quote_volume} vs ${expected.quote_volume}${at}`).toBe(true);
  }
}

function binanceSession(): { builders: Map<string, CandleBuilder>; finals: Map<string, NormalizedBar[]>; checked: number; pricesOnly: number } {
  const rest = fixtureJson<{ time: { sent_ms: number; recv_ms: number; body: unknown } } & Record<string, RestPage>>('binance-btcusdt-rest.json');
  const truth = fixtureJson<BinanceTruth>('binance-btcusdt-truth.json');
  const frames = fixtureFrames('binance-btcusdt.jsonl');
  // Clock offset exactly as BinanceHistory.syncClock measures it.
  const half = (rest.time.recv_ms - rest.time.sent_ms) / 2;
  const offset = parseBinanceTime(rest.time.body) - (rest.time.sent_ms + half);
  const builders = new Map(['1m', '3m'].map((tf) => [tf, new CandleBuilder({ venue: 'binance', symbol: 'BTCUSDT', timeframe: tf })]));
  const finals = new Map<string, NormalizedBar[]>([
    ['1m', []],
    ['3m', []],
  ]);
  const applied = new Set<string>();
  const checkpoints = new Map(truth.checkpoints.map((c) => [c.after, c.bars]));
  let checked = 0;
  let pricesOnly = 0;
  const record = (tf: string, updates: BarUpdate[]): void => {
    for (const u of updates) if (u.final) (finals.get(tf) as NormalizedBar[]).push(u.bar);
  };
  frames.forEach((f, i) => {
    for (const [tf, b] of builders) {
      const page = rest[tf] as RestPage;
      if (!applied.has(tf) && f.recv_ms > page.recv_ms) {
        applied.add(tf);
        const parsed = parseBinanceKlines(page.rows, 'BTCUSDT', tf, page.recv_ms + offset);
        record(tf, b.applyHistory(parsed, { fromMs: page.sent_ms + offset - half, toMs: page.recv_ms + offset + half }));
      }
    }
    for (const event of parseBinanceFrame(f.frame, f.recv_ms, offset)) {
      if (event.kind === 'trade') for (const [tf, b] of builders) record(tf, b.onTrade(event.trade));
      if (event.kind === 'kline') record(event.kline.timeframe, (builders.get(event.kline.timeframe) as CandleBuilder).onKline(event.kline));
    }
    const expected = checkpoints.get(i);
    if (expected === undefined || applied.size < 2) return;
    for (const [tf, want] of Object.entries(expected)) {
      const got = (builders.get(tf) as CandleBuilder).forming();
      if (want === null) {
        expect(got, `${tf} after frame ${i}`).toBeNull();
        continue;
      }
      expect(got, `${tf} after frame ${i}`).not.toBeNull();
      const bar = got as NormalizedBar;
      if (want.prices_only) {
        pricesOnly += 1;
        expectBar(bar, want.bar, { volume: false, label: `${tf} after frame ${i}` });
        expect(bar.volume).toBeLessThanOrEqual(want.bar.volume + 1e-9);
      } else {
        expectBar(bar, want.bar, { label: `${tf} after frame ${i}` });
      }
      checked += 1;
    }
  });
  return { builders, finals, checked, pricesOnly };
}

describe('Binance tick-to-candle aggregation (fixture session)', () => {
  const truth = fixtureJson<BinanceTruth>('binance-btcusdt-truth.json');
  const session = binanceSession();

  it('ticks the forming bar exactly on every trade between kline snapshots', () => {
    expect(session.checked).toBeGreaterThan(400);
    expect(session.pricesOnly).toBeGreaterThan(0);
  });

  it('closes bars with the venue kline, equal to the bar of all their trades', () => {
    for (const tf of ['1m', '3m']) {
      const got = session.finals.get(tf) as NormalizedBar[];
      const want = truth.finals[tf] as TruthBar[];
      expect(got.map((b) => b.ts_open)).toEqual(want.map((b) => b.ts_open));
      got.forEach((bar, i) => expectBar(bar, want[i] as TruthBar));
    }
  });

  it('leaves no bucket unconfirmed when every closing kline arrived', () => {
    for (const b of session.builders.values()) expect(b.unconfirmed()).toEqual([]);
  });
});

describe('Hyperliquid tick-to-candle aggregation (fixture session)', () => {
  const rest = fixtureJson<RestPage>('hyperliquid-btc-rest.json');
  const truth = fixtureJson<{ finals: TruthBar[] }>('hyperliquid-btc-truth.json');
  const frames = fixtureFrames('hyperliquid-btc.jsonl');

  it('finalizes each bucket on the next candle with every trade of it', () => {
    const b = new CandleBuilder({ venue: 'hyperliquid', symbol: 'BTC', timeframe: '1m', finalizeOnRoll: true });
    const page = parseHyperliquidCandles(rest.rows, 'BTC', '1m', rest.recv_ms);
    expect(page.forming).toBe(page.bars.at(-1)?.ts_open);
    const finals: NormalizedBar[] = [];
    let applied = false;
    let invariantChecks = 0;
    for (const f of frames) {
      if (!applied && f.recv_ms > rest.recv_ms) {
        applied = true;
        b.applyHistory(page, { fromMs: rest.sent_ms - HYPERLIQUID_CLOCK_SLACK_MS, toMs: rest.recv_ms + HYPERLIQUID_CLOCK_SLACK_MS });
      }
      for (const event of parseHyperliquidFrame(f.frame, f.recv_ms)) {
        const updates = event.kind === 'trade' ? b.onTrade(event.trade) : event.kind === 'kline' ? b.onKline(event.kline) : [];
        for (const u of updates) {
          if (u.final) finals.push(u.bar);
          expect(u.bar.high).toBeGreaterThanOrEqual(Math.max(u.bar.open, u.bar.close));
          expect(u.bar.low).toBeLessThanOrEqual(Math.min(u.bar.open, u.bar.close));
          invariantChecks += 1;
        }
      }
    }
    expect(invariantChecks).toBeGreaterThan(500);
    expect(finals.map((x) => x.ts_open)).toEqual(truth.finals.map((x) => x.ts_open));
    // Quote volume of a candle base is an estimate (Hyperliquid candles carry none).
    finals.forEach((bar, i) => expectBar(bar, truth.finals[i] as TruthBar, { quote: false }));
  });
});

const T0 = Date.UTC(2026, 11, 17, 21, 0, 0);

function trade(id: number, tsMs: number, price: number, size: number, side: 'BUY' | 'SELL' = 'BUY', first = id): LiveTrade {
  return { venue: 'binance', symbol: 'BTCUSDT', tradeId: String(id), firstSeq: first, lastSeq: id, count: id - first + 1, tsMs, eventMs: tsMs + 1, price, size, side };
}

function kline(openMs: number, values: Partial<LiveKline> & { lastSeq: number | null }): LiveKline {
  return {
    venue: 'binance',
    symbol: 'BTCUSDT',
    timeframe: '1m',
    openMs,
    closeMs: openMs + 59_999,
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    volume: 1,
    quoteVolume: 100,
    trades: 1,
    final: false,
    firstSeq: 1,
    eventMs: openMs + 1_000,
    ...values,
  };
}

describe('candle builder reconciliation rules', () => {
  it('layers only trades after the kline snapshot, and re-bases on the next kline', () => {
    const b = new CandleBuilder({ venue: 'binance', symbol: 'BTCUSDT', timeframe: '1m' });
    b.onKline(kline(T0, { open: 100, high: 101, low: 99, close: 100.5, volume: 2, quoteVolume: 201, trades: 3, firstSeq: 1, lastSeq: 3 }));
    // Trade 3 is inside the snapshot; 4 and 5 are new.
    expect(b.onTrade(trade(3, T0 + 1_500, 100.5, 0.7))[0]?.bar.volume).toBe(2);
    b.onTrade(trade(4, T0 + 1_600, 102, 0.5));
    const after5 = b.onTrade(trade(5, T0 + 1_700, 98.5, 0.25, 'SELL'))[0]?.bar as NormalizedBar;
    expect(after5).toMatchObject({ open: 100, high: 102, low: 98.5, close: 98.5, volume: 2.75, trades_count: 5 });
    expect(after5.quote_volume).toBeCloseTo(201 + 51 + 24.625, 9);
    // The next kline covers trade 4 but not 5.
    const rebased = b.onKline(kline(T0, { open: 100, high: 102, low: 99, close: 102, volume: 2.5, quoteVolume: 252, trades: 4, firstSeq: 1, lastSeq: 4 }))[0]?.bar as NormalizedBar;
    expect(rebased).toMatchObject({ high: 102, low: 98.5, close: 98.5, volume: 2.75, trades_count: 5 });
  });

  it('moves prices but adds no volume for an aggregate trade straddling the snapshot', () => {
    const b = new CandleBuilder({ venue: 'binance', symbol: 'BTCUSDT', timeframe: '1m' });
    b.onKline(kline(T0, { open: 100, high: 100, low: 100, close: 100, volume: 1, trades: 2, lastSeq: 11 }));
    const bar = b.onTrade(trade(13, T0 + 2_000, 104, 3, 'BUY', 10))[0]?.bar as NormalizedBar;
    expect(bar).toMatchObject({ high: 104, close: 104, volume: 1, trades_count: 2 });
  });

  it('ignores stale klines and duplicate trades', () => {
    const b = new CandleBuilder({ venue: 'binance', symbol: 'BTCUSDT', timeframe: '1m' });
    b.onKline(kline(T0, { close: 101, high: 101, lastSeq: 20, volume: 5 }));
    expect(b.onKline(kline(T0, { close: 99, low: 99, lastSeq: 18, volume: 4 }))).toEqual([]);
    b.onTrade(trade(21, T0 + 3_000, 101.5, 1));
    expect(b.onTrade(trade(21, T0 + 3_000, 101.5, 1))).toEqual([]);
    expect(b.forming()?.volume).toBe(6);
  });

  it('holds trades until an official bar open is known, then places them', () => {
    const b = new CandleBuilder({ venue: 'binance', symbol: 'BTCUSDT', timeframe: '1m' });
    expect(b.onTrade(trade(1, T0 + 5_000, 100, 1))).toEqual([]);
    expect(b.forming()).toBeNull();
    // A kline of the previous bucket anchors the grid; the held trade lands in the next bucket.
    const out = b.onKline(kline(T0 - 60_000, { lastSeq: 0, firstSeq: 0 }));
    expect(out.map((u) => u.bar.ts_open)).toEqual([T0, T0 - 60_000]);
    expect(b.forming()?.ts_open).toBe(T0);
  });

  it('closes on the final kline, ignores late trades, and reports buckets that missed their close', () => {
    const b = new CandleBuilder({ venue: 'binance', symbol: 'BTCUSDT', timeframe: '1m' });
    b.onKline(kline(T0, { lastSeq: 5 }));
    b.onTrade(trade(6, T0 + 59_000, 100, 1));
    b.onTrade(trade(7, T0 + 60_100, 101, 1)); // first trade of the next bucket, before the close
    expect(b.openBuckets()).toEqual([T0, T0 + 60_000]);
    const closed = b.onKline(kline(T0, { lastSeq: 6, final: true, volume: 2, trades: 2 }));
    expect(closed).toEqual([{ bar: expect.objectContaining({ ts_open: T0, volume: 2 }) as NormalizedBar, final: true }]);
    expect(b.onTrade(trade(8, T0 + 59_500, 99, 1))).toEqual([]);
    expect(b.lastFinalOpen).toBe(T0);
    // The next bucket closes without its final kline (socket gap); the one after does close.
    b.onKline(kline(T0 + 120_000, { lastSeq: 30, final: true }));
    expect(b.unconfirmed()).toEqual([T0 + 60_000]);
    b.applyHistory({ bars: [{ symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframe: '1m', ts_open: T0 + 60_000, open: 101, high: 101, low: 101, close: 101, volume: 1, quote_volume: 101, trades_count: 1 }], forming: null }, { fromMs: 0, toMs: 0 });
    expect(b.unconfirmed()).toEqual([]);
  });

  it('brackets a REST forming bar by its request window', () => {
    const b = new CandleBuilder({ venue: 'binance', symbol: 'BTCUSDT', timeframe: '1m' });
    const bar: NormalizedBar = { symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframe: '1m', ts_open: T0, open: 100, high: 101, low: 99, close: 100, volume: 10, quote_volume: 1000, trades_count: 7 };
    b.applyHistory({ bars: [bar], forming: T0 }, { fromMs: T0 + 10_000, toMs: T0 + 10_200 });
    b.onTrade(trade(1, T0 + 9_000, 120, 1)); // before the request: inside the snapshot
    expect(b.forming()).toMatchObject({ high: 101, volume: 10 });
    b.onTrade(trade(2, T0 + 10_100, 98, 1)); // within the window: prices only
    expect(b.forming()).toMatchObject({ low: 98, close: 98, volume: 10 });
    b.onTrade(trade(3, T0 + 10_300, 102, 2)); // after the answer: in full
    expect(b.forming()).toMatchObject({ high: 102, close: 102, volume: 12, trades_count: 8 });
  });

  it('steps month buckets by calendar month from an official open', () => {
    const jan = Date.UTC(2026, 0, 1);
    expect(nextBucketOpen('1M', jan)).toBe(Date.UTC(2026, 1, 1));
    expect(previousBucketOpen('1M', jan)).toBe(Date.UTC(2025, 11, 1));
    expect(bucketOpenFrom('1M', jan, Date.UTC(2026, 6, 15, 12))).toBe(Date.UTC(2026, 6, 1));
    expect(bucketOpenFrom('1M', jan, Date.UTC(2025, 10, 30))).toBe(Date.UTC(2025, 10, 1));
    expect(bucketOpenFrom('3d', T0, T0 + 4 * 86_400_000)).toBe(T0 + 3 * 86_400_000);
    expect(bucketOpenFrom('1w', T0, T0 - 1)).toBe(T0 - 7 * 86_400_000);
  });
});
