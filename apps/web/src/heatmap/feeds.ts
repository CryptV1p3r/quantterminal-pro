/**
 * What the heatmaps show, fetched from public sources that need no key: CoinGecko for coins,
 * stocks and ETFs, and the index funds' holdings files for members, sectors and sizes (iShares,
 * through this app's own server because iShares answers no other page).
 *
 * CoinGecko lets one address ask a few times a minute, so its requests go one after another, wait
 * when it says so, and every answer is kept on this device: a map opens at once with the last
 * figures, also offline, and refreshes behind them.
 */

import { assetQuotesUrl, coinQuotesUrl, parseAssetQuotes, parseCoinQuotes, parseISharesFund, type FundHoldings, type MarketQuote } from '@quantterminal/sdk';

/** Index funds whose holdings files the app's server hands out (`feedsPlugin.ts` holds the addresses). */
export type FundId = 'sp500' | 'sp100' | 'nasdaq100' | 'usmarket';

/** One thing to fetch. `key` names it in memory and on this device. */
export interface Feed<T> {
  key: string;
  /** Older than this, it is fetched again. */
  ttlMs: number;
  source: 'coingecko' | 'ishares' | 'calendar';
  url: string;
  /** Longer than usual, for an answer this app's server puts together from many requests. */
  timeoutMs?: number;
  parse: (body: string) => T;
}

const SOURCE_NAMES: Record<Feed<unknown>['source'], string> = { coingecko: 'CoinGecko', ishares: 'iShares', calendar: 'Economic calendar' };

const MINUTE = 60_000;
export const QUOTES_TTL_MS = 5 * MINUTE;
const FUND_TTL_MS = 6 * 60 * MINUTE;

export const fundFeed = (id: FundId): Feed<FundHoldings> => ({ key: `fund:${id}`, ttlMs: FUND_TTL_MS, source: 'ishares', url: `/feeds/ishares/${id}.csv`, parse: parseFund });

/** The same file of an earlier session, or `null` when the server has seen none. */
export const earlierFundFeed = (id: FundId): Feed<FundHoldings | null> => ({
  key: `fund-before:${id}`,
  ttlMs: FUND_TTL_MS,
  source: 'ishares',
  url: `/feeds/ishares/${id}-before.csv`,
  parse: (body) => (body.trim() === '' ? null : parseFund(body)),
});

function parseFund(body: string): FundHoldings {
  const fund = parseISharesFund(body);
  if (fund.holdings.length === 0) throw new Error('the holdings file lists no shares');
  return fund;
}

const quotesFeed = (key: string, url: string, parse: (payload: unknown) => MarketQuote[]): Feed<MarketQuote[]> => ({
  key,
  ttlMs: QUOTES_TTL_MS,
  source: 'coingecko',
  url,
  parse: (body) => parse(JSON.parse(body)),
});

export const coinsFeed = (page: number) => quotesFeed(`coins:${page}`, coinQuotesUrl(page), parseCoinQuotes);
export const etfsFeed = (page: number) => quotesFeed(`etfs:${page}`, assetQuotesUrl('etf', { page }), parseAssetQuotes);
export const stocksFeed = (page: number) => quotesFeed(`stocks:${page}`, assetQuotesUrl('stock', { page }), parseAssetQuotes);
/** Prices of the named stocks. `key` stands for the list, which changes a few times a year. */
export const membersFeed = (key: string, symbols: readonly string[]) => quotesFeed(`members:${key}`, assetQuotesUrl('stock', { symbols }), parseAssetQuotes);

/** What is known of a feed. */
export interface FeedState<T> {
  value: T | null;
  /** When `value` was fetched, epoch ms. */
  at: number | null;
  loading: boolean;
  error: string | null;
}

const NOTHING: FeedState<never> = { value: null, at: null, loading: false, error: null };

interface Stored {
  at: number;
  value: unknown;
}

/** Keeps answers between visits. */
export interface FeedCache {
  get(key: string): Promise<Stored | null>;
  set(key: string, stored: Stored): Promise<void>;
}

export interface FeedDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  cache: FeedCache;
}

/** Between two CoinGecko requests, and after it refused one (longer each time). */
const SPACING_MS = 1_500;
const REFUSED_WAIT_MS = [20_000, 40_000, 65_000];
const TIMEOUT_MS = 25_000;

class Refused extends Error {}

export class MarketFeeds {
  private readonly states = new Map<string, FeedState<unknown>>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly restored = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  /** The last CoinGecko request in line: the next one starts after it. */
  private queue: Promise<void> = Promise.resolve();
  private lastAsked = Number.NEGATIVE_INFINITY;
  /** When CoinGecko will be asked again after refusing, epoch ms. */
  waitingUntil: number | null = null;
  /** Changes with every state change, for `useSyncExternalStore`. */
  version = 0;

  constructor(private readonly deps: FeedDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  read<T>(feed: Feed<T>): FeedState<T> {
    return (this.states.get(feed.key) as FeedState<T> | undefined) ?? NOTHING;
  }

  /** Fetches `feed` unless it is young enough; `force` fetches it whatever its age. */
  ensure(feed: Feed<unknown>, force = false): Promise<void> {
    const running = this.running.get(feed.key);
    if (running !== undefined) return running;
    const state = this.read(feed);
    if (!force && state.at !== null && this.deps.now() - state.at < feed.ttlMs) return Promise.resolve();
    const run = this.load(feed, force).finally(() => this.running.delete(feed.key));
    this.running.set(feed.key, run);
    return run;
  }

  private set(key: string, change: Partial<FeedState<unknown>>): void {
    this.states.set(key, { ...(this.states.get(key) ?? NOTHING), ...change });
    this.changed();
  }

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /** Puts the answer kept on this device in place, once per feed, without asking the source. */
  recall(feed: Feed<unknown>): Promise<void> {
    const known = this.restored.get(feed.key);
    if (known !== undefined) return known;
    const run = this.deps.cache
      .get(feed.key)
      .then((stored) => {
        if (stored !== null && this.read(feed).at === null) this.set(feed.key, { value: stored.value, at: stored.at });
      })
      .catch(() => undefined);
    this.restored.set(feed.key, run);
    return run;
  }

  private async load(feed: Feed<unknown>, force: boolean): Promise<void> {
    this.set(feed.key, { loading: true });
    await this.recall(feed);
    const { at } = this.read(feed);
    if (!force && at !== null && this.deps.now() - at < feed.ttlMs) {
      this.set(feed.key, { loading: false, error: null });
      return;
    }
    try {
      const body = feed.source === 'coingecko' ? await this.inTurn(feed.url) : await this.get(feed.url, feed.timeoutMs);
      const value = feed.parse(body);
      const fetchedAt = this.deps.now();
      this.set(feed.key, { value, at: fetchedAt, loading: false, error: null });
      await this.deps.cache.set(feed.key, { at: fetchedAt, value }).catch(() => undefined);
    } catch (error) {
      this.set(feed.key, { loading: false, error: `${SOURCE_NAMES[feed.source]}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  /** Asks CoinGecko after the requests already in line, again after a wait when it refuses. */
  private inTurn(url: string): Promise<string> {
    const turn = this.queue.then(async () => {
      for (let attempt = 0; ; attempt += 1) {
        const pause = this.lastAsked + SPACING_MS - this.deps.now();
        if (pause > 0) await this.deps.sleep(pause);
        this.lastAsked = this.deps.now();
        try {
          return await this.get(url);
        } catch (error) {
          const wait = REFUSED_WAIT_MS[attempt];
          if (!(error instanceof Refused) || wait === undefined) throw error;
          this.waitingUntil = this.deps.now() + wait;
          this.changed();
          await this.deps.sleep(wait);
          this.waitingUntil = null;
          this.changed();
        }
      }
    });
    this.queue = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  private async get(url: string, timeoutMs = TIMEOUT_MS): Promise<string> {
    let response: Response;
    try {
      response = await this.deps.fetch(url, { signal: AbortSignal.timeout(timeoutMs), credentials: 'omit' });
    } catch (error) {
      throw new Error(error instanceof DOMException && error.name === 'TimeoutError' ? 'no answer in time' : 'could not be reached');
    }
    if (response.status === 429) throw new Refused('too many requests, try again in a minute');
    if (!response.ok) throw new Error(`answered with an error (${response.status})`);
    return response.text();
  }
}

// -- on this device --------------------------------------------------------------------------------

const DB_NAME = 'quantterminal-feeds';
const STORE = 'answers';

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

/** Answers in IndexedDB, one per feed. */
export function deviceCache(): FeedCache {
  const open = () => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    return settled(request);
  };
  let database: Promise<IDBDatabase> | null = null;
  const store = async (mode: IDBTransactionMode) => {
    database ??= open();
    return (await database).transaction(STORE, mode).objectStore(STORE);
  };
  return {
    get: async (key) => ((await settled((await store('readonly')).get(key))) as Stored | undefined) ?? null,
    set: async (key, stored) => {
      await settled((await store('readwrite')).put(stored, key));
    },
  };
}

/** The feeds of this page. */
export const marketFeeds = new MarketFeeds({
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  cache: deviceCache(),
});
