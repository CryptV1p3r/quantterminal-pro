import type { MarketQuote, SnapshotRow } from '@quantterminal/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { companies } from './companies.ts';
import { coinsFeed, earlierFundFeed, fundFeed, MarketFeeds, marketFeeds, QUOTES_TTL_MS, stocksFeed, type Feed, type FeedCache } from './feeds.ts';
import { coinSnapshot, keepCoins } from './keep.ts';

const feed = (key: string, source: Feed<string>['source'] = 'coingecko', ttlMs = 60_000): Feed<string> => ({ key, ttlMs, source, url: `https://source/${key}`, parse: (body) => body.toUpperCase() });

/** Feeds on a clock that only `sleep` and `advance` move, with answers given per request. */
function setup(answer: (url: string, count: number) => Response | Error = () => new Response('ok')) {
  const kept = new Map<string, { at: number; value: unknown }>();
  const cache: FeedCache = { get: async (key) => kept.get(key) ?? null, set: async (key, stored) => void kept.set(key, stored) };
  const asked: { url: string; at: number }[] = [];
  let clock = 1_000_000;
  const feeds = new MarketFeeds({
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    cache,
    fetch: async (url) => {
      asked.push({ url: url.replace('https://source/', ''), at: clock });
      const given = answer(url, asked.length);
      if (given instanceof Error) throw given;
      return given;
    },
  });
  return { feeds, kept, asked, advance: (ms: number) => (clock += ms) };
}

describe('MarketFeeds', () => {
  it('fetches once, keeps the answer on the device and asks again when it has grown old', async () => {
    const { feeds, kept, asked, advance } = setup();
    const f = feed('coins');
    await Promise.all([feeds.ensure(f), feeds.ensure(f)]);
    expect(feeds.read(f)).toEqual({ value: 'OK', at: 1_000_000, loading: false, error: null });
    expect(kept.get('coins')).toEqual({ at: 1_000_000, value: 'OK' });
    await feeds.ensure(f);
    expect(asked).toHaveLength(1);
    advance(60_000);
    await feeds.ensure(f);
    await feeds.ensure(f, true);
    expect(asked).toHaveLength(3);
  });

  it('opens with the answer of the last visit and fetches only an old one', async () => {
    const { feeds, kept, asked } = setup();
    kept.set('young', { at: 999_000, value: 'KEPT' });
    kept.set('old', { at: 0, value: 'KEPT' });
    await feeds.ensure(feed('young'));
    expect(feeds.read(feed('young'))).toMatchObject({ value: 'KEPT', at: 999_000, loading: false });
    const seen: (string | null)[] = [];
    feeds.subscribe(() => seen.push(feeds.read(feed('old')).value));
    await feeds.ensure(feed('old'));
    expect(seen).toEqual([null, 'KEPT', 'OK']);
    expect(asked.map((a) => a.url)).toEqual(['old']);
  });

  it('recalls an answer without asking the source', async () => {
    const { feeds, kept, asked } = setup();
    kept.set('coins', { at: 0, value: 'KEPT' });
    await feeds.recall(feed('coins'));
    await feeds.recall(feed('nothing'));
    expect(feeds.read(feed('coins')).value).toBe('KEPT');
    expect(asked).toEqual([]);
  });

  it('asks CoinGecko one request after another and other sources at once', async () => {
    const { feeds, asked } = setup();
    await Promise.all([feeds.ensure(feed('a')), feeds.ensure(feed('b')), feeds.ensure(feed('fund', 'ishares')), feeds.ensure(feed('c'))]);
    const at = Object.fromEntries(asked.map((a) => [a.url, a.at - 1_000_000]));
    expect(at).toMatchObject({ a: 0, b: 1_500, c: 3_000 });
    expect(asked.findIndex((a) => a.url === 'fund')).toBeLessThan(asked.findIndex((a) => a.url === 'b'));
  });

  it('waits when CoinGecko refuses, and says so meanwhile', async () => {
    const { feeds, asked } = setup((_, count) => (count < 3 ? new Response('slow down', { status: 429 }) : new Response('ok')));
    const waits: (number | null)[] = [];
    feeds.subscribe(() => waits.push(feeds.waitingUntil));
    await feeds.ensure(feed('coins'));
    expect(asked.map((a) => a.at - 1_000_000)).toEqual([0, 20_000, 60_000]);
    expect(waits).toContain(1_020_000);
    expect(feeds.waitingUntil).toBeNull();
    expect(feeds.read(feed('coins')).value).toBe('OK');
  });

  it('gives up after three waits and goes on with the next request', async () => {
    const { feeds } = setup((url) => (url.endsWith('coins') ? new Response('', { status: 429 }) : new Response('ok')));
    await Promise.all([feeds.ensure(feed('coins')), feeds.ensure(feed('etfs'))]);
    expect(feeds.read(feed('coins'))).toMatchObject({ value: null, loading: false, error: 'CoinGecko: too many requests, try again in a minute' });
    expect(feeds.read(feed('etfs')).value).toBe('OK');
  });

  it('keeps the last answer when a refresh fails', async () => {
    const answers = [new Response('ok'), new Error('offline'), new Response('', { status: 502 })];
    const { feeds } = setup((_, count) => answers[count - 1]!);
    const f = feed('sp500', 'ishares');
    await feeds.ensure(f);
    await feeds.ensure(f, true);
    expect(feeds.read(f)).toMatchObject({ value: 'OK', at: 1_000_000, error: 'iShares: could not be reached' });
    await feeds.ensure(f, true);
    expect(feeds.read(f)).toMatchObject({ value: 'OK', error: 'iShares: answered with an error (502)' });
  });

  it('reads a page of coins and refuses a holdings file without shares', () => {
    expect(coinsFeed(1).ttlMs).toBe(QUOTES_TTL_MS);
    expect(() => fundFeed('sp500').parse('<html>please accept</html>')).toThrow();
    expect(earlierFundFeed('sp500').parse(' \n')).toBeNull();
  });
});

describe('keepCoins', () => {
  const coin = (symbol: string, marketCap: number | null, name = symbol) => ({ id: name, symbol, name, price: 2, change: { '24h': 0.01 }, marketCap, volume: 5 }) as unknown as MarketQuote;
  const quotes = [coin('BTC', 900), coin('ABC', 5, 'Small'), coin('ABC', 9, 'Large'), coin('NONE', null)];

  it('writes one row per ticker, the larger coin of two', () => {
    expect(coinSnapshot(quotes, 7).map((r) => [r.symbol, r.name, r.weight, r.change_pct, r.as_of, r.source])).toEqual([
      ['BTC', 'BTC', 900, 0.01, 7, 'coingecko'],
      ['ABC', 'Large', 9, 0.01, 7, 'coingecko'],
    ]);
  });

  it('writes at most twice a day', async () => {
    const HOUR = 3_600_000;
    const written: number[] = [];
    const store = {
      universes: async () => (written.length === 0 ? [] : [{ universe: 'crypto', as_of: written.at(-1)!, members: 2 }]),
      upsert: async (_: string, rows: readonly SnapshotRow[]) => (written.push(rows[0]!.as_of), rows.length),
    } as unknown as Parameters<typeof keepCoins>[0];
    expect([await keepCoins(store, quotes, 0), await keepCoins(store, quotes, 11 * HOUR), await keepCoins(store, quotes, 12 * HOUR)]).toEqual([true, false, true]);
    expect(written).toEqual([0, 12 * HOUR]);
  });
});

describe('companies', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('takes names from the holdings files and logos from the quotes', async () => {
    const holdings = ['Fund Holdings as of,"Dec 21, 2026"', '', 'Ticker,Name,Sector,Asset Class,Market Value,Weight (%),Notional Value,Quantity,Price,Location,Exchange,Currency,FX Rate,Market Currency,Accrual Date', '"BRKB","BERKSHIRE HATHAWAY INC CLASS B","Financials","Equity","1,000.00","1.60","1,000.00","2.00","500.00","United States","NYSE","USD","1.00","USD","-"', ''].join('\n');
    const quote = (symbol: string, name: string) => ({ id: `${name}-xstock`, symbol, name, image: `https://assets.coingecko.com/${symbol}.png`, tokenized_market_data: { current_price: 500, market_cap: 1, total_volume: 1 } });
    vi.stubGlobal('fetch', async (url: string) => new Response(url.startsWith('/feeds/') ? holdings : JSON.stringify([quote('brk.b', 'Berkshire'), quote('nvda', 'NVIDIA')])));
    await Promise.all([marketFeeds.ensure(fundFeed('sp500')), marketFeeds.ensure(stocksFeed(1))]);
    expect(marketFeeds.read(fundFeed('sp500')).error).toBeNull();
    const known = companies();
    expect(known.get('BRKB')).toMatchObject({ name: 'Berkshire Hathaway Inc Class B', image: { framed: true } });
    expect(known.get('NVDA')?.name).toBe('NVIDIA');
    expect(companies()).toBe(known);
  });
});
