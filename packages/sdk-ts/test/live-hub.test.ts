/**
 * The hub end to end on fake sockets, timers and REST: initial backfill, live bars and closes
 * from a recorded session, the gap fill after a reconnect, backward paging, Hyperliquid close
 * confirmation, and latency.
 */

import { describe, expect, it } from 'vitest';
import { HttpError, mergeBars, newestHole, type HistorySource, type TimedPage } from '../src/live/backfill.ts';
import { parseBinanceKlines } from '../src/live/binance.ts';
import type { BarUpdate } from '../src/live/candles.ts';
import { parseHyperliquidCandles } from '../src/live/hyperliquid.ts';
import { LiveHub, liveKey, type HistoryUpdate, type LiveVenueStatus } from '../src/live/hub.ts';
import type { NormalizedBar } from '../src/primitives.ts';
import { asHyperliquidCoin, FakeTimers, fakeSockets, fixtureFrames, fixtureJson } from './live-helpers.ts';

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class FixtureHistory implements HistorySource {
  readonly pageLimit = 1000;
  readonly clockOffsetMs = 0;
  readonly calls: string[] = [];
  constructor(
    readonly venue: 'binance' | 'hyperliquid',
    private readonly pages: Record<string, TimedPage>,
    private readonly gap: TimedPage | null = null,
  ) {}
  syncClock(): Promise<void> {
    this.calls.push('time');
    return Promise.resolve();
  }
  latest(symbol: string, timeframe: string): Promise<TimedPage> {
    this.calls.push(`latest ${symbol} ${timeframe}`);
    const page = this.pages[timeframe];
    return page === undefined ? Promise.reject(new Error('no page')) : Promise.resolve(page);
  }
  before(symbol: string, timeframe: string, beforeOpenMs: number): Promise<TimedPage> {
    this.calls.push(`before ${symbol} ${timeframe} ${beforeOpenMs}`);
    const all = (this.pages[timeframe] as TimedPage).bars;
    const step = (all[1] as NormalizedBar).ts_open - (all[0] as NormalizedBar).ts_open;
    const bars = Array.from({ length: 5 }, (_, i) => ({ ...(all[0] as NormalizedBar), ts_open: beforeOpenMs - (5 - i) * step }));
    return Promise.resolve({ bars, forming: null, window: { fromMs: 0, toMs: 0 } });
  }
  from(symbol: string, timeframe: string, fromOpenMs: number): Promise<TimedPage> {
    this.calls.push(`from ${symbol} ${timeframe} ${fromOpenMs}`);
    const page = this.gap ?? (this.pages[timeframe] as TimedPage);
    return Promise.resolve({ ...page, bars: page.bars.filter((b) => b.ts_open >= fromOpenMs) });
  }
}

interface RestPage {
  sent_ms: number;
  recv_ms: number;
  rows: unknown[];
}

describe('LiveHub on Binance', () => {
  it('backfills, ticks, closes, fills the gap after a reconnect and pages backward', async () => {
    const rest = fixtureJson<Record<string, RestPage> & { gap_1m: RestPage & { from_ms: number } }>('binance-btcusdt-rest.json');
    const truth = fixtureJson<{ finals: Record<string, { ts_open: number; close: number }[]> }>('binance-btcusdt-truth.json');
    const page = (tf: string): TimedPage => {
      const p = rest[tf] as RestPage;
      return { ...parseBinanceKlines(p.rows, 'BTCUSDT', tf, p.recv_ms), window: { fromMs: p.sent_ms - 40, toMs: p.recv_ms + 40 } };
    };
    const gapPage = rest.gap_1m;
    const history = new FixtureHistory('binance', { '1m': page('1m'), '3m': page('3m') }, { ...parseBinanceKlines(gapPage.rows, 'BTCUSDT', '1m', gapPage.recv_ms), window: { fromMs: gapPage.sent_ms, toMs: gapPage.recv_ms } });
    const frames = fixtureFrames('binance-btcusdt.jsonl');
    const timers = new FakeTimers((frames[0] as { recv_ms: number }).recv_ms);
    const { factory, sockets } = fakeSockets();
    const historyEvents: [string, HistoryUpdate][] = [];
    const finals: NormalizedBar[] = [];
    let forming = 0;
    const statuses: LiveVenueStatus[] = [];
    const hub = new LiveHub(
      { sockets: factory, history: { binance: history }, timers, random: () => 0 },
      {
        history: (key, update) => historyEvents.push([key, update]),
        bars: (key, updates: BarUpdate[]) => {
          if (key !== liveKey('binance', 'BTCUSDT', '1m')) return;
          for (const u of updates) {
            if (u.final) finals.push(u.bar);
            else forming += 1;
          }
        },
        status: (s) => statuses.push(s),
      },
    );
    hub.setWants([{ venue: 'binance', symbol: 'BTCUSDT', timeframes: ['1m', '3m'], book: true }]);
    // Nothing connects or backfills before the server clock is known.
    expect(sockets.length).toBe(0);
    await flush();
    expect(sockets[0]?.url).toBe('wss://data-stream.binance.vision:443/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker/btcusdt@depth20@100ms/btcusdt@kline_1m/btcusdt@kline_3m');
    expect(history.calls).toEqual(['time', 'latest BTCUSDT 1m', 'latest BTCUSDT 3m']);
    expect(historyEvents.map(([k, u]) => [k, u.reason, u.bars.length])).toEqual([
      ['BTCUSDT@binance 1m', 'initial', (rest['1m'] as RestPage).rows.length],
      ['BTCUSDT@binance 3m', 'initial', (rest['3m'] as RestPage).rows.length],
    ]);
    sockets[0]?.open();
    for (const f of frames.slice(0, 1400)) {
      timers.advance(Math.max(0, f.recv_ms - timers.now()));
      sockets[0]?.push(f.frame);
    }
    expect(forming).toBeGreaterThan(300);
    expect(finals.map((b) => [b.ts_open, b.close])).toEqual((truth.finals['1m'] ?? []).slice(0, finals.length).map((b) => [b.ts_open, b.close]));
    expect(finals.length).toBeGreaterThanOrEqual(2);
    const status = hub.venueStatus('binance');
    expect(status.state).toBe('live');
    expect(status.latencyKind).toBe('event-age');
    expect(status.latencyMs).toBeGreaterThan(0);
    expect(status.latencyMs).toBeLessThan(400);
    // Drop the socket: the reconnect triggers a gap fill from the newest closed bar.
    const lastFinal = (finals.at(-1) as NormalizedBar).ts_open;
    sockets[0]?.drop();
    timers.advance(1_000);
    expect(sockets.length).toBe(2);
    sockets[1]?.open();
    await flush();
    expect(history.calls).toContain(`from BTCUSDT 1m ${lastFinal}`);
    const gap = historyEvents.find(([k, u]) => k === 'BTCUSDT@binance 1m' && u.reason === 'gap');
    expect(gap?.[1].bars[0]?.ts_open).toBe(lastFinal);
    // Scrolling left past the first bar.
    const oldest = (historyEvents[0]?.[1].bars[0] as NormalizedBar).ts_open;
    expect(await hub.loadOlder('BTCUSDT@binance 1m')).toBe(5);
    expect(history.calls).toContain(`before BTCUSDT 1m ${oldest}`);
    expect(historyEvents.at(-1)?.[1].reason).toBe('older');
    hub.stop();
    expect(sockets[1]?.closed).not.toBeNull();
  });

  it('retries the initial backfill when the network returns', async () => {
    const timers = new FakeTimers();
    const { factory } = fakeSockets();
    const history = new FixtureHistory('binance', {});
    const errors: string[] = [];
    const hub = new LiveHub({ sockets: factory, history: { binance: history }, timers }, { error: (m) => errors.push(m) });
    hub.setWants([{ venue: 'binance', symbol: 'ETHUSDT', timeframes: ['5m'] }]);
    await flush();
    expect(errors.some((e) => e.includes('ETHUSDT@binance 5m history'))).toBe(true);
    hub.setNetwork(false);
    hub.setNetwork(true);
    await flush();
    expect(history.calls.filter((c) => c.startsWith('latest')).length).toBe(2);
    hub.stop();
  });
});

describe('LiveHub on Hyperliquid', () => {
  // BTC on the first perp dex, and the same session as the Nasdaq-100 perp of the xyz builder dex.
  it.each(['BTC', 'xyz:XYZ100'])('finalizes %s on the next candle and confirms the close over REST', async (coin) => {
    const rest = JSON.parse(asHyperliquidCoin(JSON.stringify(fixtureJson<RestPage>('hyperliquid-btc-rest.json')), coin)) as RestPage;
    const page: TimedPage = { ...parseHyperliquidCandles(rest.rows, coin, '1m', rest.recv_ms), window: { fromMs: rest.sent_ms - 2_000, toMs: rest.recv_ms + 2_000 } };
    const history = new FixtureHistory('hyperliquid', { '1m': page });
    const frames = fixtureFrames('hyperliquid-btc.jsonl').map((f) => ({ ...f, frame: asHyperliquidCoin(f.frame, coin) }));
    const timers = new FakeTimers((frames[0] as { recv_ms: number }).recv_ms - 1_000);
    const { factory, sockets } = fakeSockets();
    const finals: number[] = [];
    const keys = new Set<string>();
    const reasons: string[] = [];
    const hub = new LiveHub(
      { sockets: factory, history: { hyperliquid: history }, timers, confirmDelayMs: 1_000 },
      {
        bars: (k, updates) => {
          keys.add(k);
          for (const u of updates) {
            expect(u.bar.symbol).toBe(coin);
            if (u.final) finals.push(u.bar.ts_open);
          }
        },
        history: (_k, u) => reasons.push(u.reason),
      },
    );
    hub.setWants([{ venue: 'hyperliquid', symbol: coin, timeframes: ['1m'], book: true }]);
    await flush();
    sockets[0]?.open();
    const subscriptions = sockets[0]?.sent.map((m) => (JSON.parse(m) as { subscription: { type: string; coin: string } }).subscription) ?? [];
    expect(subscriptions.map((s) => s.type)).toEqual(['trades', 'bbo', 'l2Book', 'candle']);
    expect(subscriptions.every((s) => s.coin === coin)).toBe(true);
    for (const f of frames) {
      timers.advance(Math.max(0, f.recv_ms - timers.now()));
      sockets[0]?.push(f.frame);
      await Promise.resolve();
    }
    timers.advance(2_000);
    await flush();
    expect([...keys]).toEqual([liveKey('hyperliquid', coin, '1m')]);
    expect(finals.length).toBeGreaterThanOrEqual(3);
    expect(reasons.filter((r) => r === 'confirm').length).toBeGreaterThanOrEqual(1);
    expect(history.calls.some((c) => c.startsWith(`from ${coin} 1m`))).toBe(true);
    expect(hub.venueStatus('hyperliquid').latencyKind).toBe('rtt');
    hub.stop();
  });
});

/** A venue with 3,000 one-minute BTC candles, serving `pageLimit` per request from `servedFromMs` on. */
class SyntheticHistory implements HistorySource {
  readonly clockOffsetMs = 0;
  readonly calls: string[] = [];
  constructor(
    readonly venue: 'binance' | 'hyperliquid',
    readonly bars: readonly NormalizedBar[],
    readonly pageLimit: number,
    private readonly servedFromMs = Number.NEGATIVE_INFINITY,
  ) {}
  syncClock(): Promise<void> {
    return Promise.resolve();
  }
  private served(): NormalizedBar[] {
    return this.bars.filter((b) => b.ts_open >= this.servedFromMs);
  }
  latest(_symbol: string, _timeframe: string, limit = this.pageLimit): Promise<TimedPage> {
    this.calls.push('latest');
    return Promise.resolve({ bars: this.served().slice(-limit), forming: null, window: { fromMs: 0, toMs: 0 } });
  }
  before(_symbol: string, _timeframe: string, beforeOpenMs: number): Promise<TimedPage> {
    this.calls.push(`before ${beforeOpenMs}`);
    return Promise.resolve({ bars: this.served().filter((b) => b.ts_open < beforeOpenMs).slice(-this.pageLimit), forming: null, window: { fromMs: 0, toMs: 0 } });
  }
  from(_symbol: string, _timeframe: string, fromOpenMs: number, limit = this.pageLimit): Promise<TimedPage> {
    this.calls.push(`from ${fromOpenMs}`);
    return Promise.resolve({ bars: this.served().filter((b) => b.ts_open >= fromOpenMs).slice(0, limit), forming: null, window: { fromMs: 0, toMs: 0 } });
  }
}

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 18, 0, 0);
const candles = (count: number): NormalizedBar[] =>
  Array.from({ length: count }, (_, i) => ({
    symbol: 'BTC',
    venue: 'hyperliquid',
    asset_class: 'CRYPTO',
    timeframe: '1m',
    ts_open: T0 + i * MINUTE,
    open: 45_000 + i,
    high: 45_001 + i,
    low: 44_999 + i,
    close: 45_000.5 + i,
    volume: 1,
    quote_volume: 45_000 + i,
    trades_count: 10,
  }));

describe('newestHole', () => {
  it('finds the newest run of missing buckets', () => {
    const bars = candles(10);
    const holed = [...bars.slice(0, 3), ...bars.slice(5, 7), ...bars.slice(9)];
    expect(newestHole(holed, '1m')).toEqual({ afterOpenMs: T0 + 6 * MINUTE, beforeOpenMs: T0 + 9 * MINUTE, missing: 2 });
    expect(newestHole(holed.slice(0, 5), '1m')).toEqual({ afterOpenMs: T0 + 2 * MINUTE, beforeOpenMs: T0 + 5 * MINUTE, missing: 2 });
    expect(newestHole(bars, '1m')).toBeNull();
    expect(newestHole([], '1m')).toBeNull();
  });
});

describe('LiveHub when requests fail', () => {
  const trade = (id: number, tsMs: number): string =>
    JSON.stringify({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', E: tsMs, s: 'BTCUSDT', a: id, p: '100.5', q: '0.1', f: id, l: id, T: tsMs, m: false, M: true } });

  /** 3,000 minutes of history whose requests fail while `errors` has any left. */
  class Unsteady extends SyntheticHistory {
    readonly errors: Error[] = [];
    override latest(symbol: string, timeframe: string, limit?: number): Promise<TimedPage> {
      const page = super.latest(symbol, timeframe, limit);
      const error = this.errors.shift();
      return error === undefined ? page : Promise.reject(error);
    }
    override from(symbol: string, timeframe: string, fromOpenMs: number, limit?: number): Promise<TimedPage> {
      const page = super.from(symbol, timeframe, fromOpenMs, limit);
      const error = this.errors.shift();
      return error === undefined ? page : Promise.reject(error);
    }
  }

  function unsteady(errors: Error[]) {
    const history = new Unsteady(
      'binance',
      candles(3_000).map((b) => ({ ...b, symbol: 'BTCUSDT', venue: 'binance' })),
      1_000,
    );
    history.errors.push(...errors);
    const timers = new FakeTimers(T0 + 3_000 * MINUTE);
    const { factory, sockets } = fakeSockets();
    const events: HistoryUpdate[] = [];
    const trades: string[] = [];
    const hub = new LiveHub(
      { sockets: factory, history: { binance: history }, timers, random: () => 1 },
      { history: (_k, u) => events.push(u), trades: (_v, _s, list) => trades.push(...list.map((t) => t.tradeId)) },
    );
    hub.setWants([{ venue: 'binance', symbol: 'BTCUSDT', timeframes: ['1m'] }]);
    return { hub, history, timers, sockets, events, trades };
  }

  it('asks for the first page again after growing waits, unless the venue refuses the symbol', async () => {
    const { hub, history, timers, events } = unsteady([new TypeError('Failed to fetch'), new HttpError(503, 'x')]);
    await flush();
    expect(events).toEqual([]);
    timers.advance(1_999);
    await flush();
    expect(history.calls.length).toBe(1);
    timers.advance(1);
    await flush();
    expect(history.calls.length).toBe(2);
    timers.advance(4_000);
    await flush();
    expect(events.map((e) => [e.reason, e.bars.length])).toEqual([['initial', 1_000]]);
    hub.stop();

    const unknown = unsteady([new HttpError(400, 'x')]);
    await flush();
    unknown.timers.advance(600_000);
    await flush();
    expect(unknown.history.calls).toEqual(['latest']);
    unknown.hub.stop();
  });

  it('keeps asking for a gap until it is filled, from where it began', async () => {
    const { hub, history, timers, sockets, events } = unsteady([]);
    await flush();
    sockets[0]?.open();
    sockets[0]?.push(trade(1, timers.now()));
    history.errors.push(new TypeError('Failed to fetch'), new TypeError('Failed to fetch'));
    sockets[0]?.drop();
    timers.advance(1_000);
    sockets[1]?.open();
    await flush();
    timers.advance(2_000);
    await flush();
    // Bars that close meanwhile must not hide the hole before them.
    const open = T0 + 3_001 * MINUTE;
    const k = { t: open, T: open + MINUTE - 1, s: 'BTCUSDT', i: '1m', f: 2, L: 3, o: '1', c: '1', h: '1', l: '1', v: '1', n: 2, x: true, q: '1', V: '1', Q: '1', B: '0' };
    sockets[1]?.push(JSON.stringify({ stream: 'btcusdt@kline_1m', data: { e: 'kline', E: open + MINUTE, s: 'BTCUSDT', k } }));
    timers.advance(4_000);
    await flush();
    const lastClosed = T0 + 2_999 * MINUTE;
    expect(history.calls).toEqual(['latest', `from ${lastClosed}`, `from ${lastClosed}`, `from ${lastClosed}`]);
    expect(events.map((e) => e.reason)).toEqual(['initial', 'gap']);
    timers.advance(600_000);
    await flush();
    expect(history.calls.length).toBe(4);
    hub.stop();
  });

  it('passes on a trade once when two sockets deliver it', async () => {
    const { hub, timers, sockets, trades } = unsteady([]);
    await flush();
    sockets[0]?.open();
    sockets[0]?.push(trade(1, timers.now()));
    sockets[0]?.push(JSON.stringify({ stream: '!serverShutdown', data: { e: 'serverShutdown', E: 10, T: 300_000 } }));
    sockets[1]?.open();
    sockets[0]?.push(trade(2, timers.now()));
    sockets[1]?.push(trade(2, timers.now()));
    sockets[1]?.push(trade(3, timers.now()));
    expect(trades).toEqual(['1', '2', '3']);
    hub.stop();
  });
});

describe('LiveHub.stitch', () => {
  async function started(history: SyntheticHistory) {
    const timers = new FakeTimers(T0 + 3_000 * MINUTE);
    const { factory } = fakeSockets();
    const events: HistoryUpdate[] = [];
    const hub = new LiveHub({ sockets: factory, history: { hyperliquid: history }, timers, initialBars: 1_000 }, { history: (_k, u) => events.push(u) });
    hub.setWants([{ venue: 'hyperliquid', symbol: 'BTC', timeframes: ['1m'] }]);
    await flush();
    return { hub, events };
  }

  it('fills the hole between cached lake bars and the first REST page', async () => {
    const all = candles(3_000);
    const history = new SyntheticHistory('hyperliquid', all, 500);
    const { hub, events } = await started(history);
    const initial = events[0];
    expect(initial?.reason).toBe('initial');
    // The chart holds the cached session (bars 0-499) and the newest 1,000 bars (2,000-2,999).
    const cached = all.slice(0, 500);
    let held = mergeBars(cached, initial?.bars ?? []);
    const hole = newestHole(held, '1m');
    expect(hole).toEqual({ afterOpenMs: T0 + 499 * MINUTE, beforeOpenMs: T0 + 2_000 * MINUTE, missing: 1_500 });
    const key = liveKey('hyperliquid', 'BTC', '1m');
    expect(await hub.stitch(key, hole?.afterOpenMs ?? 0, hole?.beforeOpenMs ?? 0)).toBe(1_500);
    expect(history.calls.filter((c) => c.startsWith('from'))).toEqual([`from ${T0 + 500 * MINUTE}`, `from ${T0 + 1_000 * MINUTE}`, `from ${T0 + 1_500 * MINUTE}`]);
    const stitched = events.at(-1);
    expect(stitched?.reason).toBe('gap');
    held = mergeBars(held, stitched?.bars ?? []);
    expect(held.map((b) => b.ts_open)).toEqual(all.map((b) => b.ts_open));
    expect(newestHole(held, '1m')).toBeNull();
    hub.stop();
  });

  it('adds nothing when the venue no longer serves the hole', async () => {
    const all = candles(3_000);
    // Like Hyperliquid's candle retention: only the newest 1,000 minutes are served.
    const history = new SyntheticHistory('hyperliquid', all, 500, T0 + 2_000 * MINUTE);
    const { hub, events } = await started(history);
    const key = liveKey('hyperliquid', 'BTC', '1m');
    expect(await hub.stitch(key, T0 + 499 * MINUTE, T0 + 2_000 * MINUTE)).toBe(0);
    expect(events.map((e) => e.reason)).toEqual(['initial']);
    // Unknown series or an empty range do nothing.
    expect(await hub.stitch('ETH@hyperliquid 1m', T0, T0 + 10 * MINUTE)).toBe(0);
    expect(await hub.stitch(key, T0 + 10 * MINUTE, T0)).toBe(0);
    hub.stop();
  });
});
