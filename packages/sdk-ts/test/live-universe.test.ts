/** Market lists: Binance exchange information and 24 h tickers, Hyperliquid perps, checked against the Decimal reading in `fixtures/live/markets.json`. */

import { describe, expect, it } from 'vitest';
import { HttpError, RateLimitedError, type FetchLike } from '../src/live/backfill.ts';
import { LiveParseError } from '../src/live/types.ts';
import {
  BINANCE_EXCHANGE_INFO_PATH,
  BINANCE_TICKERS_24H_PATH,
  binanceMarkets,
  fetchLiveMarkets,
  parseBinanceExchangeInfo,
  parseBinanceTickers24h,
  parseHyperliquidMarkets,
  type LiveMarketInfo,
} from '../src/live/universe.ts';
import { fixtureJson } from './live-helpers.ts';

interface TruthRow {
  symbol: string;
  base: string;
  quote: string;
  price: number;
  change_pct: number | null;
  quote_volume: number;
  volume_usd: number | null;
  funding?: number;
  open_interest_usd?: number;
  max_leverage?: number;
}
interface Markets {
  binance: { exchange_info: { symbols: { symbol: string; status: string; isSpotTradingAllowed: boolean }[] }; tickers_24h: { symbol: string }[] };
  hyperliquid: { meta_and_asset_ctxs: unknown };
  truth: { binance: TruthRow[]; hyperliquid: TruthRow[] };
}

const M = fixtureJson<Markets>('markets.json');

function close(actual: number | null, expected: number | null | undefined): void {
  if (expected === null || expected === undefined) {
    expect(actual).toBeNull();
    return;
  }
  expect(actual).not.toBeNull();
  expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(1e-12 * Math.max(1, Math.abs(expected)));
}

function matches(markets: LiveMarketInfo[], truth: TruthRow[]): void {
  expect(markets.map((m) => m.symbol)).toEqual(truth.map((t) => t.symbol));
  markets.forEach((m, i) => {
    const t = truth[i] as TruthRow;
    expect([m.base, m.quote]).toEqual([t.base, t.quote]);
    close(m.price, t.price);
    close(m.changePct, t.change_pct);
    close(m.quoteVolume, t.quote_volume);
    close(m.volumeUsd, t.volume_usd);
    close(m.funding, t.funding);
    close(m.openInterestUsd, t.open_interest_usd);
    expect(m.maxLeverage).toBe(t.max_leverage ?? null);
  });
}

function response(body: unknown, status = 200): Awaited<ReturnType<FetchLike>> {
  return { ok: status >= 200 && status < 300, status, headers: { get: (name) => (name === 'Retry-After' ? '7' : null) }, json: () => Promise.resolve(body) };
}

describe('Binance spot markets', () => {
  it('lists the trading spot symbols with 24 h figures, dollar volume across quotes, by volume', () => {
    const symbols = parseBinanceExchangeInfo(M.binance.exchange_info);
    const markets = binanceMarkets(symbols, parseBinanceTickers24h(M.binance.tickers_24h));
    matches(markets, M.truth.binance);
    const names = new Set(markets.map((m) => m.symbol));
    // Halted, spot-disabled and non-ASCII symbols are not offered; a delisted ticker is ignored.
    for (const gone of ['LUNAUSDT', 'OLDBTC', 'MARGINUSDT', 'GONEUSDT', '币安人生USDT']) expect(names.has(gone)).toBe(false);
    // Lira and real are priced through USDTTRY / USDTBRL, euros and BTC through their USDT pairs.
    expect(markets.filter((m) => ['TRY', 'BRL', 'EUR', 'BTC'].includes(m.quote)).every((m) => m.volumeUsd !== null)).toBe(true);
  });

  it('rejects malformed answers instead of guessing', () => {
    expect(() => parseBinanceExchangeInfo({ symbols: {} })).toThrow(LiveParseError);
    expect(() => parseBinanceExchangeInfo({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC' }] })).toThrow(/quoteAsset/);
    expect(() => parseBinanceExchangeInfo({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT', isSpotTradingAllowed: 'yes' }] })).toThrow(
      /isSpotTradingAllowed/,
    );
    expect(() => parseBinanceTickers24h({})).toThrow(LiveParseError);
    expect(() => parseBinanceTickers24h([{ symbol: 'BTCUSDT', openPrice: '1', lastPrice: 'x', quoteVolume: '1', count: 1 }])).toThrow(/lastPrice/);
  });

  it('asks the market-data host for trading symbols and all tickers', async () => {
    const urls: string[] = [];
    const fetcher: FetchLike = (url) => {
      urls.push(url);
      return Promise.resolve(response(url.includes('exchangeInfo') ? M.binance.exchange_info : M.binance.tickers_24h));
    };
    const markets = await fetchLiveMarkets('binance', { fetch: fetcher, base: 'https://data.example' });
    expect(urls.sort()).toEqual([`https://data.example${BINANCE_EXCHANGE_INFO_PATH}`, `https://data.example${BINANCE_TICKERS_24H_PATH}`].sort());
    expect(urls.some((u) => u.includes('symbolStatus=TRADING') && u.includes('showPermissionSets=false'))).toBe(true);
    expect(markets).toHaveLength(M.truth.binance.length);
  });

  it('reports rate limits and HTTP errors', async () => {
    await expect(fetchLiveMarkets('binance', { fetch: () => Promise.resolve(response({}, 429)) })).rejects.toBeInstanceOf(RateLimitedError);
    await expect(fetchLiveMarkets('binance', { fetch: () => Promise.resolve(response({}, 503)) })).rejects.toBeInstanceOf(HttpError);
  });
});

describe('Hyperliquid perps', () => {
  it('lists every listed coin with mark, 24 h change, volume, funding and open interest', () => {
    matches(parseHyperliquidMarkets(M.hyperliquid.meta_and_asset_ctxs), M.truth.hyperliquid);
  });

  it('leaves delisted coins out and keeps a coin without a previous day price', () => {
    const markets = parseHyperliquidMarkets(M.hyperliquid.meta_and_asset_ctxs);
    expect(markets.some((m) => m.symbol === 'LUNA')).toBe(false);
    expect(markets.find((m) => m.symbol === 'NEW')?.changePct).toBeNull();
    expect(markets.find((m) => m.symbol === 'kPEPE')?.quote).toBe('USDC');
  });

  it('rejects contexts that do not line up with the universe', () => {
    const [meta, ctxs] = M.hyperliquid.meta_and_asset_ctxs as [unknown, unknown[]];
    expect(() => parseHyperliquidMarkets([meta, ctxs.slice(1)])).toThrow(/asset contexts/);
    expect(() => parseHyperliquidMarkets({})).toThrow(LiveParseError);
  });

  it('posts metaAndAssetCtxs to the info endpoint', async () => {
    const calls: { url: string; body: string | undefined; method: string | undefined }[] = [];
    const fetcher: FetchLike = (url, init) => {
      calls.push({ url, body: init?.body, method: init?.method });
      return Promise.resolve(response(M.hyperliquid.meta_and_asset_ctxs));
    };
    const markets = await fetchLiveMarkets('hyperliquid', { fetch: fetcher, base: 'https://info.example/info' });
    expect(calls).toEqual([{ url: 'https://info.example/info', body: '{"type":"metaAndAssetCtxs"}', method: 'POST' }]);
    expect(markets.map((m) => m.symbol)).toEqual(M.truth.hyperliquid.map((t) => t.symbol));
  });
});
