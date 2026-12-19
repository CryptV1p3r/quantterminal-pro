/**
 * Every market a live venue offers, for the market picker: symbol, base and quote, last (or
 * mark) price, 24 h change and volume, and for perpetuals funding, open interest and leverage.
 *
 * Binance spot: `GET /api/v3/exchangeInfo?symbolStatus=TRADING&showPermissionSets=false`
 * (weight 20) names the symbols that trade; `GET /api/v3/ticker/24hr?type=MINI` (weight 80, all
 * symbols) gives open, last and quote volume, all decimal strings. Both are served by the
 * market-data-only host. Symbols the stream client does not take (anything outside `A-Z0-9`),
 * halted pairs and pairs without spot trading are left out; a ticker without a listed symbol
 * (delisted) is ignored. Dollar volume prices each quote through its USDT pair (`EURUSDT`, or
 * `1 / USDTTRY`), USDT itself at 1, so pairs in BTC, euros or lira sort with the dollar ones.
 *
 * Hyperliquid perpetuals, on every perp dex: `POST /info {"type": "perpDexs"}` names the dexes
 * (`[null, {name, ...}, ...]`, the first perp dex as `null`), and `{"type": "metaAndAssetCtxs",
 * "dex": name}` (no `dex` for the first one) answers each as `[meta, ctxs]`, the asset contexts
 * aligned with `meta.universe` by index (decimal strings, some `null`). `allPerpMetas` is not
 * used: it returns every dex's meta but no asset contexts. Builder-deployed (HIP-3) dexes name
 * their coins `dex:COIN` (`xyz:SP500`, `xyz:XYZ100`: Trade[XYZ]'s S&P 500 and Nasdaq-100
 * perps), which stream like any other coin; a dex answering coins without its prefix is refused.
 * Each dex settles in its `collateralToken`, a spot token: `POST /info {"type":
 * "spotMetaAndAssetCtxs"}` names it and prices it through its spot pair against USDC (token 0,
 * at 1), so volumes of dexes that settle in other stablecoins sort with the rest; a collateral
 * without a USDC pair has no dollar volume. Spot contexts are matched to pairs by their `coin`
 * name (real answers hold more contexts than pairs). Delisted coins, and names outside
 * `[a-z0-9]:` + `[A-Za-z0-9]` the stream client does not take, are left out. Prices are mark
 * prices, volume `dayNtlVlm` in the collateral, funding the hourly rate, open interest in coins
 * (shown in dollars at the mark). A builder dex that cannot be read is reported, not fatal.
 */

import { BINANCE_REST_BASE, isBinanceSymbol } from './binance.ts';
import { RateLimitedError, readJson, type FetchLike } from './backfill.ts';
import { HYPERLIQUID_INFO_URL, isHyperliquidCoin } from './hyperliquid.ts';
import { finiteNumber, integer, LiveParseError, record, text, type LiveVenue } from './types.ts';

export interface LiveMarketInfo {
  venue: LiveVenue;
  /** As the venue names it: `BTCUSDT`, `kPEPE`. */
  symbol: string;
  base: string;
  /** Quote asset; perpetuals settle in their collateral (`USDC`). */
  quote: string;
  /** Last trade (Binance) or mark price (Hyperliquid). */
  price: number | null;
  /** Change over 24 h, percent; `null` without a reference price. */
  changePct: number | null;
  /** Value traded over 24 h, in the quote asset. */
  quoteVolume: number | null;
  /** Value traded over 24 h in dollars, the sort key across quotes; `null` when the quote has no dollar price. */
  volumeUsd: number | null;
  /** Hourly funding rate (fraction), perpetuals only. */
  funding: number | null;
  /** Open interest in dollars at the mark, perpetuals only. */
  openInterestUsd: number | null;
  /** Maximum leverage, perpetuals only. */
  maxLeverage: number | null;
  /** Builder-deployed Hyperliquid perp dex (`xyz`); `null` on the first dex and on Binance. */
  dex: string | null;
}

export const BINANCE_EXCHANGE_INFO_PATH = '/api/v3/exchangeInfo?symbolStatus=TRADING&showPermissionSets=false';
export const BINANCE_TICKERS_24H_PATH = '/api/v3/ticker/24hr?type=MINI';
/** Names of every perp dex, the first perp dex (`null`) first. */
export const HYPERLIQUID_PERP_DEXS_REQUEST = { type: 'perpDexs' } as const;
/** Meta and asset contexts of one perp dex; the first perp dex is asked without `dex`. */
export function hyperliquidMarketsRequest(dex: string | null): { type: 'metaAndAssetCtxs'; dex?: string } {
  return dex === null ? { type: 'metaAndAssetCtxs' } : { type: 'metaAndAssetCtxs', dex };
}
/** Perp dexes read at once: each request weighs 20 of the 1,200 an IP may spend per minute. */
export const HYPERLIQUID_DEX_CONCURRENCY = 4;
/** Spot tokens and pairs: names and USDC prices of the dexes' collateral tokens. */
export const HYPERLIQUID_SPOT_REQUEST = { type: 'spotMetaAndAssetCtxs' } as const;

export interface BinanceSymbolInfo {
  symbol: string;
  base: string;
  quote: string;
}

/** The symbols of an `exchangeInfo` answer that trade on spot and that the stream client takes. */
export function parseBinanceExchangeInfo(body: unknown): BinanceSymbolInfo[] {
  const symbols = record(body, 'exchangeInfo').symbols;
  if (!Array.isArray(symbols)) throw new LiveParseError('exchangeInfo.symbols is not an array');
  const out: BinanceSymbolInfo[] = [];
  symbols.forEach((value: unknown, i) => {
    const s = record(value, `symbols[${i}]`);
    const symbol = text(s.symbol, `symbols[${i}].symbol`);
    const status = text(s.status, `symbols[${i}].status`);
    const base = text(s.baseAsset, `symbols[${i}].baseAsset`);
    const quote = text(s.quoteAsset, `symbols[${i}].quoteAsset`);
    if (s.isSpotTradingAllowed !== undefined && typeof s.isSpotTradingAllowed !== 'boolean') {
      throw new LiveParseError(`symbols[${i}].isSpotTradingAllowed is not a boolean`);
    }
    if (status !== 'TRADING' || s.isSpotTradingAllowed === false || !isBinanceSymbol(symbol)) return;
    out.push({ symbol, base, quote });
  });
  return out;
}

export interface BinanceTicker24h {
  symbol: string;
  open: number;
  last: number;
  quoteVolume: number;
  trades: number;
}

/** A `ticker/24hr` answer for all symbols (`MINI` or `FULL`), by symbol. */
export function parseBinanceTickers24h(body: unknown): Map<string, BinanceTicker24h> {
  if (!Array.isArray(body)) throw new LiveParseError('ticker/24hr is not an array');
  const out = new Map<string, BinanceTicker24h>();
  body.forEach((value: unknown, i) => {
    const t = record(value, `tickers[${i}]`);
    const symbol = text(t.symbol, `tickers[${i}].symbol`);
    out.set(symbol, {
      symbol,
      open: finiteNumber(t.openPrice, `tickers[${i}].openPrice`),
      last: finiteNumber(t.lastPrice, `tickers[${i}].lastPrice`),
      quoteVolume: finiteNumber(t.quoteVolume, `tickers[${i}].quoteVolume`),
      trades: integer(t.count, `tickers[${i}].count`),
    });
  });
  return out;
}

function changePct(last: number, reference: number): number | null {
  return reference > 0 ? ((last - reference) / reference) * 100 : null;
}

/** Larger dollar volume first; markets without one last; then by symbol. */
export function compareByVolume(a: LiveMarketInfo, b: LiveMarketInfo): number {
  if (a.volumeUsd === null || b.volumeUsd === null) {
    if (a.volumeUsd !== b.volumeUsd) return a.volumeUsd === null ? 1 : -1;
  } else if (a.volumeUsd !== b.volumeUsd) {
    return b.volumeUsd - a.volumeUsd;
  }
  return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
}

/** Binance spot markets: listed symbols joined with their tickers, sorted by dollar volume. */
export function binanceMarkets(symbols: readonly BinanceSymbolInfo[], tickers: ReadonlyMap<string, BinanceTicker24h>): LiveMarketInfo[] {
  const listed = new Set(symbols.map((s) => s.symbol));
  const lastOf = (symbol: string): number | null => (listed.has(symbol) ? (tickers.get(symbol)?.last ?? null) : null);
  const quoteUsd = new Map<string, number | null>();
  const dollarsPer = (quote: string): number | null => {
    if (quote === 'USDT') return 1;
    const cached = quoteUsd.get(quote);
    if (cached !== undefined) return cached;
    const direct = lastOf(`${quote}USDT`);
    const inverse = lastOf(`USDT${quote}`);
    const value = direct !== null && direct > 0 ? direct : inverse !== null && inverse > 0 ? 1 / inverse : null;
    quoteUsd.set(quote, value);
    return value;
  };
  return symbols
    .map((s): LiveMarketInfo => {
      const t = tickers.get(s.symbol);
      const perQuote = dollarsPer(s.quote);
      return {
        venue: 'binance',
        symbol: s.symbol,
        base: s.base,
        quote: s.quote,
        price: t?.last ?? null,
        changePct: t === undefined ? null : changePct(t.last, t.open),
        quoteVolume: t?.quoteVolume ?? null,
        volumeUsd: t === undefined || perQuote === null ? null : t.quoteVolume * perQuote,
        funding: null,
        openInterestUsd: null,
        maxLeverage: null,
        dex: null,
      };
    })
    .sort(compareByVolume);
}

function optionalNumber(value: unknown, field: string): number | null {
  return value === null || value === undefined ? null : finiteNumber(value, field);
}

export interface HyperliquidCollateral {
  name: string;
  /** Dollars (USDC) per token; `null` without a USDC spot pair. */
  usd: number | null;
}

function pairOf(value: unknown, field: string): [unknown, unknown] {
  if (!Array.isArray(value) || value.length !== 2) throw new LiveParseError(`${field} is not a [meta, contexts] pair`);
  return [value[0], value[1]];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The asset context of each spot pair by its position in `universe`, `undefined` for a pair without one. */
function spotContexts(names: readonly string[], ctxs: readonly unknown[]): (i: number) => Record<string, unknown> | undefined {
  if (ctxs.every((c) => isRecord(c) && typeof c.coin === 'string')) {
    const byCoin = new Map((ctxs as Record<string, unknown>[]).map((c) => [c.coin as string, c]));
    return (i) => byCoin.get(names[i] ?? '');
  }
  if (ctxs.length !== names.length) throw new LiveParseError(`${names.length} spot pairs but ${ctxs.length} asset contexts without pair names`);
  return (i) => record(ctxs[i], `spot contexts[${i}]`);
}

/**
 * Spot tokens of a `spotMetaAndAssetCtxs` answer by index, priced in USDC (token 0) through their
 * USDC pair. Real answers name each context's pair in `coin` (`PURR/USDC`, `@150`) and hold more
 * contexts than `universe` has pairs, in another order, so contexts are matched by that name; the
 * documented example has no `coin` and one context per pair, matched by position.
 */
export function parseHyperliquidSpotTokens(body: unknown): Map<number, HyperliquidCollateral> {
  const [metaValue, ctxs] = pairOf(body, 'spotMetaAndAssetCtxs');
  const meta = record(metaValue, 'spot meta');
  const tokens = meta.tokens;
  const universe = meta.universe;
  if (!Array.isArray(tokens)) throw new LiveParseError('spot meta.tokens is not an array');
  if (!Array.isArray(universe)) throw new LiveParseError('spot meta.universe is not an array');
  if (!Array.isArray(ctxs)) throw new LiveParseError('spot asset contexts are not an array');
  const pairs = universe.map((value: unknown, i) => record(value, `spot universe[${i}]`));
  const contextOf = spotContexts(
    pairs.map((pair, i) => text(pair.name, `spot universe[${i}].name`)),
    ctxs,
  );
  const usdOf = new Map<number, number>([[0, 1]]);
  pairs.forEach((pair, i) => {
    const legs = pair.tokens;
    if (!Array.isArray(legs) || legs.length !== 2) throw new LiveParseError(`spot universe[${i}].tokens is not [base, quote]`);
    const base = integer(legs[0], `spot universe[${i}].tokens[0]`);
    const quote = integer(legs[1], `spot universe[${i}].tokens[1]`);
    if (quote !== 0 || base === 0 || usdOf.has(base)) return;
    const c = contextOf(i);
    if (c === undefined) return;
    const price = optionalNumber(c.midPx, `spot contexts of ${String(pair.name)}.midPx`) ?? optionalNumber(c.markPx, `spot contexts of ${String(pair.name)}.markPx`);
    if (price !== null && price > 0) usdOf.set(base, price);
  });
  const out = new Map<number, HyperliquidCollateral>();
  tokens.forEach((value: unknown, i) => {
    const t = record(value, `spot tokens[${i}]`);
    const index = integer(t.index, `spot tokens[${i}].index`);
    out.set(index, { name: text(t.name, `spot tokens[${i}].name`), usd: usdOf.get(index) ?? null });
  });
  return out;
}

/** The dex of a perp name: `xyz` for `xyz:SP500`, `null` for `BTC`. */
export function hyperliquidDexOf(name: string): string | null {
  const colon = name.indexOf(':');
  return colon < 0 ? null : name.slice(0, colon);
}

/** Dex names the stream client takes as a coin prefix. */
const DEX_NAME = /^[a-z0-9]{1,16}$/;

/**
 * Builder-deployed perp dexes of a `perpDexs` answer (`[null, {name, fullName, ...}, ...]`, the
 * first perp dex as `null`), in the venue's order. Names the stream client cannot take as a coin
 * prefix, and repeats, are left out.
 */
export function parseHyperliquidPerpDexs(body: unknown): string[] {
  if (!Array.isArray(body) || body.length === 0 || body[0] !== null) throw new LiveParseError('perpDexs is not [null, {name}, ...]');
  const names: string[] = [];
  body.slice(1).forEach((value: unknown, i) => {
    const name = text(record(value, `perpDexs[${i + 1}]`).name, `perpDexs[${i + 1}].name`);
    if (DEX_NAME.test(name) && !names.includes(name)) names.push(name);
  });
  return names;
}

/**
 * Perpetuals of one dex from its `metaAndAssetCtxs` answer (`[meta, ctxs]`, contexts aligned with
 * `meta.universe`), with the dex's collateral from `parseHyperliquidSpotTokens`; delisted coins
 * left out, in the venue's order. Every coin must carry the dex's prefix (none on the first dex).
 */
export function parseHyperliquidDexMarkets(dex: string | null, body: unknown, tokens: ReadonlyMap<number, HyperliquidCollateral>): LiveMarketInfo[] {
  const label = dex === null ? 'the first perp dex' : `perp dex ${dex}`;
  const [metaValue, ctxs] = pairOf(body, `metaAndAssetCtxs of ${label}`);
  const meta = record(metaValue, `${label} meta`);
  const universe = meta.universe;
  if (!Array.isArray(universe)) throw new LiveParseError(`${label} universe is not an array`);
  if (!Array.isArray(ctxs)) throw new LiveParseError(`${label} asset contexts are not an array`);
  if (ctxs.length !== universe.length) throw new LiveParseError(`${label}: ${universe.length} coins but ${ctxs.length} asset contexts`);
  if (universe.length === 0) return [];
  const coins = universe.map((value: unknown, i) => record(value, `${label} universe[${i}]`));
  const names = coins.map((u, i) => text(u.name, `${label} universe[${i}].name`));
  const stray = names.find((n) => hyperliquidDexOf(n) !== dex);
  if (stray !== undefined) throw new LiveParseError(`${label} answered ${stray}, a coin of another dex`);
  const collateralIndex = integer(meta.collateralToken, `${label} collateralToken`);
  const collateral = tokens.get(collateralIndex);
  if (collateral === undefined) throw new LiveParseError(`${label} settles in spot token ${collateralIndex}, which the spot meta does not list`);
  const out: LiveMarketInfo[] = [];
  coins.forEach((u, i) => {
    const name = names[i] ?? '';
    const maxLeverage = finiteNumber(u.maxLeverage, `${label} universe[${i}].maxLeverage`);
    if (u.isDelisted === true || !isHyperliquidCoin(name)) return;
    const field = `${label} contexts[${i}]`;
    const c = record(ctxs[i], field);
    const mark = optionalNumber(c.markPx, `${field}.markPx`);
    const prev = optionalNumber(c.prevDayPx, `${field}.prevDayPx`);
    const volume = optionalNumber(c.dayNtlVlm, `${field}.dayNtlVlm`);
    const openInterest = optionalNumber(c.openInterest, `${field}.openInterest`);
    const usd = collateral.usd;
    out.push({
      venue: 'hyperliquid',
      symbol: name,
      base: dex === null ? name : name.slice(dex.length + 1),
      quote: collateral.name,
      price: mark,
      changePct: mark === null || prev === null ? null : changePct(mark, prev),
      quoteVolume: volume,
      volumeUsd: volume === null || usd === null ? null : volume * usd,
      funding: optionalNumber(c.funding, `${field}.funding`),
      openInterestUsd: openInterest === null || mark === null || usd === null ? null : openInterest * mark * usd,
      maxLeverage,
      dex,
    });
  });
  return out;
}

export interface MarketListOptions {
  fetch?: FetchLike;
  /** Binance REST base, or the Hyperliquid info URL. */
  base?: string;
  /** Wait before the one retry of a failed Hyperliquid dex request, unless the venue asks for longer (default 1 s). */
  retryDelayMs?: number;
}

/** A Hyperliquid builder dex left out of a market list, and why. */
export interface UnavailableDex {
  dex: string;
  reason: string;
}

export interface LiveMarketList {
  /** Every market read, sorted by dollar volume. */
  markets: LiveMarketInfo[];
  /** Builder dexes whose markets could not be read after a retry (their perps are not in `markets`), by name. */
  unavailable: UnavailableDex[];
}

function defaultFetch(): FetchLike {
  const f = (globalThis as { fetch?: FetchLike }).fetch;
  if (f === undefined) throw new Error('no fetch available; pass one in the options');
  return f.bind(globalThis);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Every market of `venue`. Binance: two REST calls. Hyperliquid: `perpDexs` and
 * `spotMetaAndAssetCtxs`, then `metaAndAssetCtxs` of each perp dex, at most
 * `HYPERLIQUID_DEX_CONCURRENCY` at a time. A dex request that fails over the network is retried
 * once; a builder dex that still fails (or answers something unreadable) is listed in
 * `unavailable` instead of failing the list, while a failure of the first perp dex, the dex list
 * or the spot meta fails it.
 */
export async function fetchLiveMarkets(venue: LiveVenue, options: MarketListOptions = {}): Promise<LiveMarketList> {
  const fetcher = options.fetch ?? defaultFetch();
  if (venue === 'binance') {
    const base = options.base ?? BINANCE_REST_BASE;
    const [info, tickers] = await Promise.all([readJson(fetcher, `${base}${BINANCE_EXCHANGE_INFO_PATH}`), readJson(fetcher, `${base}${BINANCE_TICKERS_24H_PATH}`)]);
    return { markets: binanceMarkets(parseBinanceExchangeInfo(info), parseBinanceTickers24h(tickers)), unavailable: [] };
  }
  const url = options.base ?? HYPERLIQUID_INFO_URL;
  const retryDelayMs = options.retryDelayMs ?? 1_000;
  const post = (request: object) => readJson(fetcher, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
  const [dexList, spot] = await Promise.all([post(HYPERLIQUID_PERP_DEXS_REQUEST), post(HYPERLIQUID_SPOT_REQUEST)]);
  const dexes = parseHyperliquidPerpDexs(dexList);
  const tokens = parseHyperliquidSpotTokens(spot);
  const read = async (dex: string | null): Promise<LiveMarketInfo[]> => {
    const ask = () => post(hyperliquidMarketsRequest(dex));
    let body: unknown;
    try {
      body = await ask();
    } catch (error) {
      // A rate limit waits as long as the venue asks, up to 5 s: the list is not worth a longer stall.
      await sleep(error instanceof RateLimitedError ? Math.max(retryDelayMs, Math.min(error.retryAfterMs, 5_000)) : retryDelayMs);
      body = await ask();
    }
    return parseHyperliquidDexMarkets(dex, body, tokens);
  };
  const builder: LiveMarketInfo[][] = [];
  const unavailable: UnavailableDex[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < dexes.length) {
      const dex = dexes[next] as string;
      next += 1;
      try {
        builder.push(await read(dex));
      } catch (error) {
        unavailable.push({ dex, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  const workers = Array.from({ length: Math.min(HYPERLIQUID_DEX_CONCURRENCY - 1, dexes.length) }, worker);
  const [first] = await Promise.all([read(null), ...workers]);
  return {
    markets: [first, ...builder].flat().sort(compareByVolume),
    unavailable: unavailable.sort((a, b) => (a.dex < b.dex ? -1 : a.dex > b.dex ? 1 : 0)),
  };
}
