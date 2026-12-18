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
 * Hyperliquid perpetuals: `POST /info {"type": "metaAndAssetCtxs"}` returns `[meta, ctxs]`,
 * the asset contexts aligned with `meta.universe` by index (decimal strings, some `null`).
 * Delisted coins are left out. Builder-deployed dexes (`dex:COIN` names) are not listed: the
 * live client streams the first perp dex only. Prices are mark prices, volume `dayNtlVlm` in
 * USDC, funding the hourly rate, open interest in coins (shown in dollars at the mark).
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
}

export const BINANCE_EXCHANGE_INFO_PATH = '/api/v3/exchangeInfo?symbolStatus=TRADING&showPermissionSets=false';
export const BINANCE_TICKERS_24H_PATH = '/api/v3/ticker/24hr?type=MINI';
export const HYPERLIQUID_MARKETS_REQUEST = { type: 'metaAndAssetCtxs' } as const;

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
      };
    })
    .sort(compareByVolume);
}

function optionalNumber(value: unknown, field: string): number | null {
  return value === null || value === undefined ? null : finiteNumber(value, field);
}

/** Hyperliquid perpetuals of a `metaAndAssetCtxs` answer, delisted coins left out, sorted by volume. */
export function parseHyperliquidMarkets(body: unknown): LiveMarketInfo[] {
  if (!Array.isArray(body) || body.length !== 2) throw new LiveParseError('metaAndAssetCtxs is not a [meta, contexts] pair');
  const universe = record(body[0], 'meta').universe;
  const ctxs: unknown = body[1];
  if (!Array.isArray(universe)) throw new LiveParseError('meta.universe is not an array');
  if (!Array.isArray(ctxs)) throw new LiveParseError('asset contexts are not an array');
  if (ctxs.length !== universe.length) throw new LiveParseError(`${universe.length} coins but ${ctxs.length} asset contexts`);
  const out: LiveMarketInfo[] = [];
  universe.forEach((value: unknown, i) => {
    const u = record(value, `universe[${i}]`);
    const name = text(u.name, `universe[${i}].name`);
    const maxLeverage = finiteNumber(u.maxLeverage, `universe[${i}].maxLeverage`);
    if (u.isDelisted === true || !isHyperliquidCoin(name)) return;
    const c = record(ctxs[i], `contexts[${i}]`);
    const mark = optionalNumber(c.markPx, `contexts[${i}].markPx`);
    const prev = optionalNumber(c.prevDayPx, `contexts[${i}].prevDayPx`);
    const volume = optionalNumber(c.dayNtlVlm, `contexts[${i}].dayNtlVlm`);
    const openInterest = optionalNumber(c.openInterest, `contexts[${i}].openInterest`);
    out.push({
      venue: 'hyperliquid',
      symbol: name,
      base: name,
      quote: 'USDC',
      price: mark,
      changePct: mark === null || prev === null ? null : changePct(mark, prev),
      quoteVolume: volume,
      volumeUsd: volume,
      funding: optionalNumber(c.funding, `contexts[${i}].funding`),
      openInterestUsd: openInterest === null || mark === null ? null : openInterest * mark,
      maxLeverage,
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

/** Every market of `venue`, sorted by dollar volume (two REST calls on Binance, one on Hyperliquid). */
export async function fetchLiveMarkets(venue: LiveVenue, options: MarketListOptions = {}): Promise<LiveMarketInfo[]> {
  const fetcher = options.fetch ?? defaultFetch();
  if (venue === 'binance') {
    const base = options.base ?? BINANCE_REST_BASE;
    const [info, tickers] = await Promise.all([readJson(fetcher, `${base}${BINANCE_EXCHANGE_INFO_PATH}`), readJson(fetcher, `${base}${BINANCE_TICKERS_24H_PATH}`)]);
    return binanceMarkets(parseBinanceExchangeInfo(info), parseBinanceTickers24h(tickers));
  }
  const body = JSON.stringify(HYPERLIQUID_MARKETS_REQUEST);
  const answer = await readJson(fetcher, options.base ?? HYPERLIQUID_INFO_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  return parseHyperliquidMarkets(answer);
}
