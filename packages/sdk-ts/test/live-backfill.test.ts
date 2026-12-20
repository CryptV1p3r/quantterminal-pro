/** REST history: requests, server-clock windows, rate limits, merging and gap fills. */

import { describe, expect, it } from 'vitest';
import { BinanceHistory, CLOCK_SAMPLES, fillGap, HttpError, HyperliquidHistory, mergeBars, RateLimitedError, type FetchLike, type HistorySource, type TimedPage } from '../src/live/backfill.ts';
import type { NormalizedBar } from '../src/primitives.ts';
import { fixtureJson } from './live-helpers.ts';

function bar(ts: number, close = 100): NormalizedBar {
  return { symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframe: '1m', ts_open: ts, open: close, high: close, low: close, close, volume: 1, quote_volume: close, trades_count: 1 };
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Awaited<ReturnType<FetchLike>> {
  return { ok: status >= 200 && status < 300, status, headers: { get: (name) => headers[name] ?? null }, json: () => Promise.resolve(body) };
}

class Clock {
  t = 1_797_541_120_000;
  now(): number {
    return this.t;
  }
}

describe('Binance REST history', () => {
  it('measures the server clock and brackets each page by it', async () => {
    const clock = new Clock();
    const urls: string[] = [];
    const rest = fixtureJson<Record<string, { rows: unknown[] }>>('binance-btcusdt-rest.json');
    const fetcher: FetchLike = (url) => {
      urls.push(url);
      clock.t += 100; // 100 ms round trips
      if (url.endsWith('/api/v3/time')) return Promise.resolve(response({ serverTime: clock.t - 50 + 250 }));
      return Promise.resolve(response((rest['1m'] as { rows: unknown[] }).rows));
    };
    const source = new BinanceHistory({ fetch: fetcher, clock });
    await source.syncClock();
    expect(urls).toEqual(Array.from({ length: CLOCK_SAMPLES }, () => 'https://data-api.binance.vision/api/v3/time'));
    expect(source.clockOffsetMs).toBe(250);
    expect(source.clockErrorMs).toBe(50);
    const sent = clock.t;
    const page = await source.latest('BTCUSDT', '1m', 30);
    expect(urls.at(-1)).toBe('https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=30');
    expect(page.window).toEqual({ fromMs: sent + 250 - 50, toMs: sent + 100 + 250 + 50 });
    await source.before('BTCUSDT', '1m', 1_000_000);
    expect(urls.at(-1)).toContain('endTime=999999');
    await source.from('BTCUSDT', '1m', 2_000_000, 500);
    expect(urls.at(-1)).toContain('limit=500&startTime=2000000');
  });

  it('keeps the clock sample with the shortest round trip', async () => {
    // The local clock runs 250 ms behind the server. The cold first request spends 700 ms on
    // DNS, TCP and TLS before the server stamps its time 50 ms before the answer arrives; a
    // single sample would read the offset as 250 + 350 = 600 ms and every trade 350 ms late.
    const clock = new Clock();
    const trips = [800, 120, 90, 140];
    let call = 0;
    const fetcher: FetchLike = () => {
      const trip = trips[call] ?? 100;
      call += 1;
      clock.t += trip;
      return Promise.resolve(response({ serverTime: clock.t - (call === 1 ? 50 : trip / 2) + 250 }));
    };
    const source = new BinanceHistory({ fetch: fetcher, clock });
    await source.syncClock();
    expect(call).toBe(CLOCK_SAMPLES);
    expect(source.clockOffsetMs).toBe(250);
    expect(source.clockErrorMs).toBe(45);
  });

  it('reports rate limits with Retry-After and other HTTP errors', async () => {
    const limited = new BinanceHistory({ fetch: () => Promise.resolve(response({}, 429, { 'Retry-After': '7' })) });
    await expect(limited.latest('BTCUSDT', '1m')).rejects.toEqual(new RateLimitedError(429, 7_000));
    const banned = new BinanceHistory({ fetch: () => Promise.resolve(response({}, 418)) });
    await expect(banned.latest('BTCUSDT', '1m')).rejects.toMatchObject({ status: 418, retryAfterMs: 60_000 });
    const broken = new BinanceHistory({ fetch: () => Promise.resolve(response({}, 500)) });
    await expect(broken.latest('BTCUSDT', '1m')).rejects.toBeInstanceOf(HttpError);
  });
});

describe('Hyperliquid REST history', () => {
  it('posts candleSnapshot ranges sized to the page', async () => {
    const clock = new Clock();
    const bodies: unknown[] = [];
    const rest = fixtureJson<{ rows: unknown[] }>('hyperliquid-btc-rest.json');
    const fetcher: FetchLike = (url, init) => {
      expect(url).toBe('https://api.hyperliquid.xyz/info');
      expect(init?.method).toBe('POST');
      bodies.push(JSON.parse(init?.body ?? 'null'));
      return Promise.resolve(response(rest.rows));
    };
    const source = new HyperliquidHistory({ fetch: fetcher, clock });
    const page = await source.latest('BTC', '1m', 10);
    expect(bodies[0]).toEqual({ type: 'candleSnapshot', req: { coin: 'BTC', interval: '1m', startTime: clock.t - 600_000, endTime: clock.t } });
    expect(page.bars.length).toBe(10);
    const older = await source.before('BTC', '1m', (rest.rows[5] as { t: number }).t, 1000);
    expect(older.bars.every((b) => b.ts_open < (rest.rows[5] as { t: number }).t)).toBe(true);
    expect(older.forming).toBeNull();
  });
});

describe('merging and gap fills', () => {
  it('merges without duplicates, the incoming bar winning', () => {
    const a = [bar(1), bar(2), bar(3)];
    expect(mergeBars(a, [bar(4), bar(5)]).map((b) => b.ts_open)).toEqual([1, 2, 3, 4, 5]);
    expect(mergeBars(a, [bar(-1), bar(0)]).map((b) => b.ts_open)).toEqual([-1, 0, 1, 2, 3]);
    const merged = mergeBars(a, [bar(5), bar(3, 101), bar(2, 102), bar(2, 103)]);
    expect(merged.map((b) => [b.ts_open, b.close])).toEqual([
      [1, 100],
      [2, 103],
      [3, 101],
      [5, 100],
    ]);
    expect(mergeBars([], [bar(2), bar(1), bar(2, 9)]).map((b) => [b.ts_open, b.close])).toEqual([
      [1, 100],
      [2, 9],
    ]);
  });

  class PagedSource implements HistorySource {
    readonly venue = 'binance' as const;
    readonly clockOffsetMs = 0;
    readonly calls: string[] = [];
    constructor(
      readonly pageLimit: number,
      private readonly all: NormalizedBar[],
      private readonly forming: number | null,
    ) {}
    syncClock(): Promise<void> {
      return Promise.resolve();
    }
    private page(bars: NormalizedBar[]): TimedPage {
      return { bars, forming: bars.some((b) => b.ts_open === this.forming) ? this.forming : null, window: { fromMs: 0, toMs: 1 } };
    }
    latest(_s: string, _tf: string, limit = this.pageLimit): Promise<TimedPage> {
      this.calls.push(`latest ${limit}`);
      return Promise.resolve(this.page(this.all.slice(-limit)));
    }
    before(_s: string, _tf: string, beforeOpenMs: number, limit = this.pageLimit): Promise<TimedPage> {
      this.calls.push(`before ${beforeOpenMs}`);
      return Promise.resolve(this.page(this.all.filter((b) => b.ts_open < beforeOpenMs).slice(-limit)));
    }
    from(_s: string, _tf: string, fromOpenMs: number, limit = this.pageLimit): Promise<TimedPage> {
      this.calls.push(`from ${fromOpenMs}`);
      return Promise.resolve(this.page(this.all.filter((b) => b.ts_open >= fromOpenMs).slice(0, limit)));
    }
  }

  it('pages forward from the newest closed bar to the forming one', async () => {
    const all = Array.from({ length: 25 }, (_, i) => bar(i * 60_000));
    const source = new PagedSource(10, all, 24 * 60_000);
    const gap = await fillGap(source, 'BTCUSDT', '1m', 3 * 60_000, 24 * 60_000 + 5_000);
    expect(source.calls).toEqual(['from 180000', 'from 780000', 'from 1380000']);
    expect(gap.bars.map((b) => b.ts_open / 60_000)).toEqual(Array.from({ length: 22 }, (_, i) => i + 3));
    expect(gap.forming).toBe(24 * 60_000);
    expect(gap.reset).toBe(false);
    expect(gap.requests).toBe(3);
  });

  it('resets to the newest page when the gap is longer than the page budget', async () => {
    const all = Array.from({ length: 100 }, (_, i) => bar(i * 60_000));
    const source = new PagedSource(10, all, 99 * 60_000);
    const gap = await fillGap(source, 'BTCUSDT', '1m', 0, 99 * 60_000 + 1, 5);
    expect(gap.reset).toBe(true);
    expect(source.calls).toEqual(['latest 10']);
    expect(gap.bars[0]?.ts_open).toBe(90 * 60_000);
  });
});
