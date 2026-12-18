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
 * Hyperliquid perpetuals, on every perp dex: `POST /info {"type": "allPerpMetas"}` returns one
 * `[meta, ctxs]` pair per dex, the first perp dex first, the asset contexts aligned with
 * `meta.universe` by index (decimal strings, some `null`). Builder-deployed (HIP-3) dexes name
 * their coins `dex:COIN` (`xyz:SP500`, `xyz:XYZ100`: Trade[XYZ]'s S&P 500 and Nasdaq-100
 * perps), which stream like any other coin; every coin of one entry must carry the same dex
 * and the first entry none, or the answer is refused as misaligned. Each dex settles in its
 * `collateralToken`, a spot token: `POST /info {"type": "spotMetaAndAssetCtxs"}` names it and
 * prices it through its spot pair against USDC (token 0, at 1), so volumes of dexes that
 * settle in other stablecoins sort with the rest; a collateral without a USDC pair has no
 * dollar volume. Delisted coins, and names outside `[a-z0-9]:` + `[A-Za-z0-9]` the stream
 * client does not take, are left out. Prices are mark prices, volume `dayNtlVlm` in the
 * collateral, funding the hourly rate, open interest in coins (shown in dollars at the mark).
 */

import { BINANCE_REST_BASE, isBinanceSymbol } from './binance.ts';
import { readJson, type FetchLike } from './backfill.ts';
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
/** Meta and asset contexts of every perp dex, the first dex first. */
export const HYPERLIQUID_MARKETS_REQUEST = { type: 'allPerpMetas' } as const;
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

/** Spot tokens of a `spotMetaAndAssetCtxs` answer by index, priced in USDC (token 0) through their USDC pair. */
export function parseHyperliquidSpotTokens(body: unknown): Map<number, HyperliquidCollateral> {
  const [metaValue, ctxs] = pairOf(body, 'spotMetaAndAssetCtxs');
  const meta = record(metaValue, 'spot meta');
  const tokens = meta.tokens;
  const universe = meta.universe;
  if (!Array.isArray(tokens)) throw new LiveParseError('spot meta.tokens is not an array');
  if (!Array.isArray(universe)) throw new LiveParseError('spot meta.universe is not an array');
  if (!Array.isArray(ctxs)) throw new LiveParseError('spot asset contexts are not an array');
  if (ctxs.length !== universe.length) throw new LiveParseError(`${universe.length} spot pairs but ${ctxs.length} asset contexts`);
  const usdOf = new Map<number, number>([[0, 1]]);
  universe.forEach((value: unknown, i) => {
    const pair = record(value, `spot universe[${i}]`);
    const legs = pair.tokens;
    if (!Array.isArray(legs) || legs.length !== 2) throw new LiveParseError(`spot universe[${i}].tokens is not [base, quote]`);
    const base = integer(legs[0], `spot universe[${i}].tokens[0]`);
    const quote = integer(legs[1], `spot universe[${i}].tokens[1]`);
    if (quote !== 0 || base === 0 || usdOf.has(base)) return;
    const c = record(ctxs[i], `spot contexts[${i}]`);
    const price = optionalNumber(c.midPx, `spot contexts[${i}].midPx`) ?? optionalNumber(c.markPx, `spot contexts[${i}].markPx`);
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

/**
 * Hyperliquid perpetuals of every dex in an `allPerpMetas` answer, with their collateral from
 * `parseHyperliquidSpotTokens`: delisted coins left out, sorted by dollar volume.
 */
export function parseHyperliquidMarkets(body: unknown, tokens: ReadonlyMap<number, HyperliquidCollateral>): LiveMarketInfo[] {
  if (!Array.isArray(body) || body.length === 0) throw new LiveParseError('allPerpMetas is not a list of perp dexes');
  const out: LiveMarketInfo[] = [];
  const seen = new Set<string | null>();
  body.forEach((entry: unknown, d) => {
    const [metaValue, ctxs] = pairOf(entry, `perp dex ${d}`);
    const meta = record(metaValue, `perp dex ${d} meta`);
    const universe = meta.universe;
    if (!Array.isArray(universe)) throw new LiveParseError(`perp dex ${d} universe is not an array`);
    if (!Array.isArray(ctxs)) throw new LiveParseError(`perp dex ${d} asset contexts are not an array`);
    if (ctxs.length !== universe.length) throw new LiveParseError(`perp dex ${d}: ${universe.length} coins but ${ctxs.length} asset contexts`);
    if (universe.length === 0) return;
    const names = universe.map((value: unknown, i) => text(record(value, `perp dex ${d} universe[${i}]`).name, `perp dex ${d} universe[${i}].name`));
    const dex = hyperliquidDexOf(names[0] ?? '');
    if (names.some((n) => hyperliquidDexOf(n) !== dex) || (d === 0) !== (dex === null) || seen.has(dex)) {
      throw new LiveParseError(`perp dex ${d} mixes or repeats dex prefixes (${JSON.stringify(names.slice(0, 3))})`);
    }
    seen.add(dex);
    const collateralIndex = integer(meta.collateralToken, `perp dex ${d} collateralToken`);
    const collateral = tokens.get(collateralIndex);
    if (collateral === undefined) throw new LiveParseError(`perp dex ${d} settles in spot token ${collateralIndex}, which the spot meta does not list`);
    universe.forEach((value: unknown, i) => {
      const u = record(value, `perp dex ${d} universe[${i}]`);
      const name = names[i] ?? '';
      const maxLeverage = finiteNumber(u.maxLeverage, `perp dex ${d} universe[${i}].maxLeverage`);
      if (u.isDelisted === true || !isHyperliquidCoin(name)) return;
      const field = `perp dex ${d} contexts[${i}]`;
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
  });
  return out.sort(compareByVolume);
}

export interface MarketListOptions {
  fetch?: FetchLike;
  /** Binance REST base, or the Hyperliquid info URL. */
  base?: string;
}

function defaultFetch(): FetchLike {
  const f = (globalThis as { fetch?: FetchLike }).fetch;
  if (f === undefined) throw new Error('no fetch available; pass one in the options');
  return f.bind(globalThis);
}

/** Every market of `venue`, sorted by dollar volume (two REST calls on each venue). */
export async function fetchLiveMarkets(venue: LiveVenue, options: MarketListOptions = {}): Promise<LiveMarketInfo[]> {
  const fetcher = options.fetch ?? defaultFetch();
  if (venue === 'binance') {
    const base = options.base ?? BINANCE_REST_BASE;
    const [info, tickers] = await Promise.all([readJson(fetcher, `${base}${BINANCE_EXCHANGE_INFO_PATH}`), readJson(fetcher, `${base}${BINANCE_TICKERS_24H_PATH}`)]);
    return binanceMarkets(parseBinanceExchangeInfo(info), parseBinanceTickers24h(tickers));
  }
  const url = options.base ?? HYPERLIQUID_INFO_URL;
  const post = (request: object) => readJson(fetcher, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
  const [perps, spot] = await Promise.all([post(HYPERLIQUID_MARKETS_REQUEST), post(HYPERLIQUID_SPOT_REQUEST)]);
  return parseHyperliquidMarkets(perps, parseHyperliquidSpotTokens(spot));
}
