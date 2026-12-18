/** Market lists: Binance exchange information and 24 h tickers, Hyperliquid perps on every perp dex, checked against the Decimal reading in `fixtures/live/markets.json`. */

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
  parseHyperliquidSpotTokens,
  type LiveMarketInfo,
} from '../src/live/universe.ts';
import { fixtureJson } from './live-helpers.ts';

interface TruthRow {
  symbol: string;
  base: string;
  quote: string;
  dex?: string | null;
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
  hyperliquid: { all_perp_metas: unknown[]; spot_meta_and_asset_ctxs: unknown };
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
    expect([m.base, m.quote, m.dex]).toEqual([t.base, t.quote, t.dex ?? null]);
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
  const tokens = () => parseHyperliquidSpotTokens(M.hyperliquid.spot_meta_and_asset_ctxs);
  const markets = () => parseHyperliquidMarkets(M.hyperliquid.all_perp_metas, tokens());

  it('lists every listed coin of every perp dex with mark, 24 h change, volume, funding and open interest', () => {
    matches(markets(), M.truth.hyperliquid);
  });

  it('lists the S&P 500 and Nasdaq-100 perps of the xyz builder dex under their full names', () => {
    const byName = new Map(markets().map((m) => [m.symbol, m]));
    for (const name of ['xyz:SP500', 'xyz:XYZ100']) {
      expect(byName.get(name)).toMatchObject({ venue: 'hyperliquid', dex: 'xyz', base: name.slice(4), quote: 'USDC' });
    }
    expect(byName.get('BTC')?.dex).toBeNull();
  });

  it('leaves delisted coins out and keeps a coin without a previous day price', () => {
    const list = markets();
    for (const gone of ['LUNA', 'xyz:OLD']) expect(list.some((m) => m.symbol === gone)).toBe(false);
    expect(list.find((m) => m.symbol === 'NEW')?.changePct).toBeNull();
    expect(list.find((m) => m.symbol === 'kPEPE')?.quote).toBe('USDC');
  });

  it('prices collateral tokens through their USDC pair, and has no dollar volume without one', () => {
    const t = tokens();
    expect(t.get(0)).toEqual({ name: 'USDC', usd: 1 });
    expect(t.get(2)).toEqual({ name: 'USDH', usd: 0.9996 });
    // HFUN has no mid price: the mark stands in. ABCD trades against USDH only.
    expect(t.get(3)).toEqual({ name: 'HFUN', usd: 21.5 });
    expect(t.get(7)).toEqual({ name: 'ABCD', usd: null });
    const list = markets();
    expect(list.find((m) => m.symbol === 'flx:OIL')?.quote).toBe('USDH');
    const test = list.find((m) => m.symbol === 'abc:TEST');
    expect([test?.volumeUsd, test?.openInterestUsd]).toEqual([null, null]);
    expect(list.at(-1)?.symbol).toBe('abc:TEST');
  });

  it('rejects dexes that do not line up', () => {
    const dexes = M.hyperliquid.all_perp_metas as [Record<string, unknown>, unknown[]][];
    const [meta, ctxs] = dexes[0] as [Record<string, unknown>, unknown[]];
    const xyz = dexes[1] as [Record<string, unknown>, unknown[]];
    const t = tokens();
    expect(() => parseHyperliquidMarkets([[meta, ctxs.slice(1)]], t)).toThrow(/asset contexts/);
    expect(() => parseHyperliquidMarkets({}, t)).toThrow(LiveParseError);
    expect(() => parseHyperliquidMarkets([], t)).toThrow(LiveParseError);
    // The first dex has no prefix, a builder dex one prefix, and no dex appears twice.
    expect(() => parseHyperliquidMarkets([xyz], t)).toThrow(/dex prefixes/);
    expect(() => parseHyperliquidMarkets([dexes[0], [meta, ctxs]], t)).toThrow(/dex prefixes/);
    expect(() => parseHyperliquidMarkets([dexes[0], xyz, xyz], t)).toThrow(/dex prefixes/);
    const mixed = { ...xyz[0], universe: [...(xyz[0].universe as unknown[]).slice(0, 1), { name: 'flx:OIL', maxLeverage: 10 }] };
    expect(() => parseHyperliquidMarkets([dexes[0], [mixed, xyz[1].slice(0, 2)]], t)).toThrow(/dex prefixes/);
    expect(() => parseHyperliquidMarkets([dexes[0], [{ ...xyz[0], collateralToken: 99 }, xyz[1]]], t)).toThrow(/spot token 99/);
    expect(() => parseHyperliquidSpotTokens([{ tokens: [], universe: [{ name: '@1', tokens: [1, 0] }] }, []])).toThrow(/spot pairs/);
  });

  it('posts allPerpMetas and spotMetaAndAssetCtxs to the info endpoint', async () => {
    const calls: { url: string; body: string | undefined; method: string | undefined }[] = [];
    const fetcher: FetchLike = (url, init) => {
      calls.push({ url, body: init?.body, method: init?.method });
      return Promise.resolve(response(init?.body?.includes('spotMetaAndAssetCtxs') === true ? M.hyperliquid.spot_meta_and_asset_ctxs : M.hyperliquid.all_perp_metas));
    };
    const list = await fetchLiveMarkets('hyperliquid', { fetch: fetcher, base: 'https://info.example/info' });
    expect(calls.sort((a, b) => ((a.body ?? '') < (b.body ?? '') ? -1 : 1))).toEqual([
      { url: 'https://info.example/info', body: '{"type":"allPerpMetas"}', method: 'POST' },
      { url: 'https://info.example/info', body: '{"type":"spotMetaAndAssetCtxs"}', method: 'POST' },
    ]);
    expect(list.map((m) => m.symbol)).toEqual(M.truth.hyperliquid.map((t) => t.symbol));
  });
});
