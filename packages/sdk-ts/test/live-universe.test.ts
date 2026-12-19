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
  HYPERLIQUID_DEX_CONCURRENCY,
  parseHyperliquidDexMarkets,
  parseHyperliquidPerpDexs,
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
  hyperliquid: { perp_dexs: unknown[]; meta_and_asset_ctxs: Record<string, [Record<string, unknown>, unknown[]]>; spot_meta_and_asset_ctxs: unknown };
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
    const list = await fetchLiveMarkets('binance', { fetch: fetcher, base: 'https://data.example' });
    expect(urls.sort()).toEqual([`https://data.example${BINANCE_EXCHANGE_INFO_PATH}`, `https://data.example${BINANCE_TICKERS_24H_PATH}`].sort());
    expect(urls.some((u) => u.includes('symbolStatus=TRADING') && u.includes('showPermissionSets=false'))).toBe(true);
    expect(list.markets).toHaveLength(M.truth.binance.length);
    expect(list.unavailable).toEqual([]);
  });

  it('reports rate limits and HTTP errors', async () => {
    await expect(fetchLiveMarkets('binance', { fetch: () => Promise.resolve(response({}, 429)) })).rejects.toBeInstanceOf(RateLimitedError);
    await expect(fetchLiveMarkets('binance', { fetch: () => Promise.resolve(response({}, 503)) })).rejects.toBeInstanceOf(HttpError);
  });
});

/** The info endpoint as the venue answers it: `perpDexs`, `spotMetaAndAssetCtxs` and `metaAndAssetCtxs` per dex, from the fixture. */
function infoEndpoint(answer: (request: { type: string; dex?: string }) => Awaited<ReturnType<FetchLike>> | undefined = () => undefined) {
  const requests: { type: string; dex?: string }[] = [];
  let running = 0;
  let peak = 0;
  const fetcher: FetchLike = async (url, init) => {
    expect([url, init?.method]).toEqual(['https://info.example/info', 'POST']);
    const request = JSON.parse(init?.body ?? '{}') as { type: string; dex?: string };
    requests.push(request);
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    running -= 1;
    const custom = answer(request);
    if (custom !== undefined) return custom;
    if (request.type === 'perpDexs') return response(M.hyperliquid.perp_dexs);
    if (request.type === 'spotMetaAndAssetCtxs') return response(M.hyperliquid.spot_meta_and_asset_ctxs);
    const dex = M.hyperliquid.meta_and_asset_ctxs[request.dex ?? ''];
    if (request.type === 'metaAndAssetCtxs' && dex !== undefined && request.dex !== '') return response(dex);
    return response({}, 422);
  };
  return { fetcher, requests, peak: () => peak };
}

describe('Hyperliquid perps', () => {
  const tokens = () => parseHyperliquidSpotTokens(M.hyperliquid.spot_meta_and_asset_ctxs);
  const answers = M.hyperliquid.meta_and_asset_ctxs;
  const dexOf = (key: string) => answers[key] as [Record<string, unknown>, unknown[]];
  const fetchAll = (endpoint = infoEndpoint()) => fetchLiveMarkets('hyperliquid', { fetch: endpoint.fetcher, base: 'https://info.example/info', retryDelayMs: 0 });

  it('lists every listed coin of every perp dex with mark, 24 h change, volume, funding and open interest', async () => {
    const list = await fetchAll();
    matches(list.markets, M.truth.hyperliquid);
    expect(list.unavailable).toEqual([]);
  });

  it('lists the S&P 500 and Nasdaq-100 perps of the xyz builder dex under their full names', async () => {
    const byName = new Map((await fetchAll()).markets.map((m) => [m.symbol, m]));
    for (const name of ['xyz:SP500', 'xyz:XYZ100']) {
      expect(byName.get(name)).toMatchObject({ venue: 'hyperliquid', dex: 'xyz', base: name.slice(4), quote: 'USDC' });
    }
    expect(byName.get('BTC')?.dex).toBeNull();
  });

  it('leaves delisted coins out and keeps a coin without a previous day price', async () => {
    const list = (await fetchAll()).markets;
    for (const gone of ['LUNA', 'xyz:OLD']) expect(list.some((m) => m.symbol === gone)).toBe(false);
    expect(list.find((m) => m.symbol === 'NEW')?.changePct).toBeNull();
    expect(list.find((m) => m.symbol === 'kPEPE')?.quote).toBe('USDC');
  });

  it('prices collateral tokens through their USDC pair, and has no dollar volume without one', async () => {
    const t = tokens();
    expect(t.get(0)).toEqual({ name: 'USDC', usd: 1 });
    expect(t.get(2)).toEqual({ name: 'USDH', usd: 0.9996 });
    // HFUN has no mid price: the mark stands in. ABCD trades against USDH only.
    expect(t.get(3)).toEqual({ name: 'HFUN', usd: 21.5 });
    expect(t.get(7)).toEqual({ name: 'ABCD', usd: null });
    const list = (await fetchAll()).markets;
    expect(list.find((m) => m.symbol === 'flx:OIL')?.quote).toBe('USDH');
    const test = list.find((m) => m.symbol === 'abc:TEST');
    expect([test?.volumeUsd, test?.openInterestUsd]).toEqual([null, null]);
    expect(list.at(-1)?.symbol).toBe('abc:TEST');
  });

  it('matches spot contexts to pairs by name: the venue answers more contexts than pairs, in another order', () => {
    const [meta, ctxs] = M.hyperliquid.spot_meta_and_asset_ctxs as [Record<string, unknown>, Record<string, unknown>[]];
    expect(ctxs.length).toBeGreaterThan((meta.universe as unknown[]).length);
    expect(ctxs.map((c) => c.coin)).not.toEqual((meta.universe as { name: string }[]).map((p) => p.name));
    // Without names the documented one-context-per-pair order is the only reading.
    const unnamed = (meta.universe as { name: string }[]).map((p) => {
      const { coin: _coin, ...rest } = ctxs.find((c) => c.coin === p.name) as Record<string, unknown>;
      return rest;
    });
    expect(parseHyperliquidSpotTokens([meta, unnamed])).toEqual(tokens());
    expect(() => parseHyperliquidSpotTokens([meta, unnamed.slice(1)])).toThrow(/without pair names/);
    // A pair whose context is missing has no price; it is not an error.
    const withoutUsdh = ctxs.filter((c) => c.coin !== '@150');
    expect(parseHyperliquidSpotTokens([meta, withoutUsdh]).get(2)).toEqual({ name: 'USDH', usd: null });
  });

  it('reads the builder dexes of perpDexs, leaving out names the stream client cannot take', () => {
    expect(parseHyperliquidPerpDexs(M.hyperliquid.perp_dexs)).toEqual(['xyz', 'flx', 'abc', 'zero']);
    expect(parseHyperliquidPerpDexs([null, { name: 'xyz' }, { name: 'Bad Dex' }, { name: 'xyz' }, { name: 'km' }])).toEqual(['xyz', 'km']);
    expect(parseHyperliquidPerpDexs([null])).toEqual([]);
    expect(() => parseHyperliquidPerpDexs([])).toThrow(LiveParseError);
    expect(() => parseHyperliquidPerpDexs([{ name: 'xyz' }])).toThrow(LiveParseError);
    expect(() => parseHyperliquidPerpDexs([null, { fullName: 'XYZ' }])).toThrow(/name/);
  });

  it('rejects a dex answer that does not line up', () => {
    const t = tokens();
    const [meta, ctxs] = dexOf('');
    const xyz = dexOf('xyz');
    expect(parseHyperliquidDexMarkets('zero', dexOf('zero'), t)).toEqual([]);
    expect(() => parseHyperliquidDexMarkets(null, [meta, ctxs.slice(1)], t)).toThrow(/asset contexts/);
    expect(() => parseHyperliquidDexMarkets(null, {}, t)).toThrow(LiveParseError);
    // allPerpMetas answers metas without contexts: not a dex answer.
    expect(() => parseHyperliquidDexMarkets(null, [meta], t)).toThrow(/\[meta, contexts\]/);
    // Coins must carry the asked dex's prefix, and none on the first dex.
    expect(() => parseHyperliquidDexMarkets(null, xyz, t)).toThrow(/xyz:XYZ100, a coin of another dex/);
    expect(() => parseHyperliquidDexMarkets('xyz', [meta, ctxs], t)).toThrow(/BTC, a coin of another dex/);
    expect(() => parseHyperliquidDexMarkets('flx', xyz, t)).toThrow(/another dex/);
    expect(() => parseHyperliquidDexMarkets('xyz', [{ ...xyz[0], collateralToken: 99 }, xyz[1]], t)).toThrow(/spot token 99/);
  });

  it('asks perpDexs, spotMetaAndAssetCtxs and metaAndAssetCtxs of each dex, a few at a time', async () => {
    const endpoint = infoEndpoint();
    await fetchAll(endpoint);
    const asked = endpoint.requests.map((r) => JSON.stringify(r)).sort();
    expect(asked).toEqual(
      [
        '{"type":"perpDexs"}',
        '{"type":"spotMetaAndAssetCtxs"}',
        '{"type":"metaAndAssetCtxs"}',
        '{"type":"metaAndAssetCtxs","dex":"xyz"}',
        '{"type":"metaAndAssetCtxs","dex":"flx"}',
        '{"type":"metaAndAssetCtxs","dex":"abc"}',
        '{"type":"metaAndAssetCtxs","dex":"zero"}',
      ].sort(),
    );
    expect(endpoint.peak()).toBeLessThanOrEqual(HYPERLIQUID_DEX_CONCURRENCY);
  });

  it('retries a failed dex request once, then lists the dex as unavailable instead of failing the list', async () => {
    const failures = new Map<string, number>();
    const endpoint = infoEndpoint((request) => {
      if (request.type !== 'metaAndAssetCtxs') return undefined;
      const dex = request.dex ?? '';
      failures.set(dex, (failures.get(dex) ?? 0) + 1);
      // flx is rate limited once and then answers; abc never answers; xyz answers garbage.
      if (dex === 'flx' && failures.get(dex) === 1) return { ...response({}, 429), headers: { get: (name: string) => (name === 'Retry-After' ? '0' : null) } };
      if (dex === 'abc') return response({}, 503);
      if (dex === 'xyz') return response({ error: 'unknown dex' });
      return undefined;
    });
    const list = await fetchAll(endpoint);
    expect(failures.get('flx')).toBe(2);
    expect(failures.get('abc')).toBe(2);
    // An unreadable answer is not asked again.
    expect(failures.get('xyz')).toBe(1);
    expect(list.unavailable.map((u) => u.dex)).toEqual(['abc', 'xyz']);
    expect(list.unavailable[0]?.reason).toMatch(/503/);
    expect(list.unavailable[1]?.reason).toMatch(/meta, contexts/);
    const symbols = list.markets.map((m) => m.symbol);
    expect(symbols).toContain('flx:OIL');
    expect(symbols.some((s) => s.startsWith('xyz:') || s.startsWith('abc:'))).toBe(false);
    expect(symbols).toEqual(M.truth.hyperliquid.map((t) => t.symbol).filter((s) => !s.startsWith('xyz:') && !s.startsWith('abc:')));
  });

  it('fails the list when the first perp dex, the dex list or the spot meta cannot be read', async () => {
    const failing = (type: string, dex?: string) =>
      fetchAll(infoEndpoint((r) => (r.type === type && r.dex === dex ? response({}, 503) : undefined)));
    await expect(failing('metaAndAssetCtxs')).rejects.toBeInstanceOf(HttpError);
    await expect(failing('perpDexs')).rejects.toBeInstanceOf(HttpError);
    await expect(failing('spotMetaAndAssetCtxs')).rejects.toBeInstanceOf(HttpError);
  });
});
