/**
 * Quotes for whole markets from CoinGecko's keyless API: coins (`/coins/markets`) and the
 * tokenized versions of US stocks and ETFs (`/rwas/markets`), each with its change over five
 * windows and a logo. A tokenized share trades around the clock and follows the listed one, so its
 * price and changes stand in for the stock's; its market cap is what was issued on chain, not the
 * company's. Answers are checked field by field: they come from outside.
 */

import { MarketDataError } from './market.ts';

export const QUOTE_WINDOWS = ['1h', '24h', '7d', '30d', '1y'] as const;
export type QuoteWindow = (typeof QUOTE_WINDOWS)[number];

export interface MarketQuote {
  /** CoinGecko's id, unique where symbols are not. */
  id: string;
  /** Upper case: `BTC`, `NVDA`, `BRK.B`. */
  symbol: string;
  name: string;
  /** An https address on CoinGecko's image hosts. */
  image: string | null;
  /** US dollars, like every amount here. */
  price: number | null;
  marketCap: number | null;
  /** Market cap with every coin that will exist counted. */
  dilutedCap: number | null;
  /** Traded in the last 24 hours. */
  volume: number | null;
  high24h: number | null;
  low24h: number | null;
  /** Change over each window as a fraction (0.012 = +1.2 %). */
  change: Record<QuoteWindow, number | null>;
  /** Epoch milliseconds of the last trade behind the price. */
  updatedMs: number | null;
}

/** Most rows the API gives in one answer. */
export const QUOTES_PER_PAGE = 250;
const API = 'https://api.coingecko.com/api/v3';
const IMAGE_HOSTS = new Set(['coin-images.coingecko.com', 'assets.coingecko.com']);

/** Coins by market cap, largest first. */
export function coinQuotesUrl(page = 1, perPage = QUOTES_PER_PAGE): string {
  const query = new URLSearchParams({ vs_currency: 'usd', order: 'market_cap_desc', per_page: String(perPage), page: String(page), price_change_percentage: QUOTE_WINDOWS.join(',') });
  return `${API}/coins/markets?${query.toString()}`;
}

/** Tokenized stocks or ETFs: a page of all of them, or those of `symbols` (at most {@link QUOTES_PER_PAGE}). */
export function assetQuotesUrl(type: 'stock' | 'etf', which: { page: number } | { symbols: readonly string[] }): string {
  const query = new URLSearchParams({ asset_type: type, order: 'market_cap_desc', per_page: String(QUOTES_PER_PAGE), price_change_percentage: QUOTE_WINDOWS.join(',') });
  if ('page' in which) query.set('page', String(which.page));
  else query.set('symbols', which.symbols.map((s) => s.toLowerCase()).join(','));
  return `${API}/rwas/markets?${query.toString()}`;
}

/** The mark of a company that issues tokenized shares, which stands in where the share itself has no logo. */
const ISSUER_MARK = /\/(?:dinari|ondo|xstocks|backed)-logo[^/]*$/i;

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

function imageUrl(value: unknown): string | null {
  const address = text(value);
  if (address === null) return null;
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && IMAGE_HOSTS.has(url.hostname) && !ISSUER_MARK.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

function quote(asset: Fields, market: Fields): MarketQuote | null {
  const id = text(asset.id);
  const symbol = text(asset.symbol);
  if (id === null || symbol === null) return null;
  const updated = Date.parse(text(market.last_updated) ?? '');
  const change = {} as Record<QuoteWindow, number | null>;
  for (const window of QUOTE_WINDOWS) {
    const percent = finite(market[`price_change_percentage_${window}_in_currency`]) ?? (window === '24h' ? finite(market.price_change_percentage_24h) : null);
    change[window] = percent === null ? null : percent / 100;
  }
  return {
    id,
    symbol: symbol.toUpperCase(),
    name: text(asset.name) ?? symbol.toUpperCase(),
    image: imageUrl(asset.image),
    price: finite(market.current_price),
    marketCap: finite(market.market_cap),
    dilutedCap: finite(market.fully_diluted_valuation),
    volume: finite(market.total_volume),
    high24h: finite(market.high_24h),
    low24h: finite(market.low_24h),
    change,
    updatedMs: Number.isFinite(updated) ? updated : null,
  };
}

function quotes(payload: unknown, market: (row: Fields) => unknown): MarketQuote[] {
  if (!Array.isArray(payload)) throw new MarketDataError('coingecko', 'expected an array of markets');
  const out: MarketQuote[] = [];
  for (const row of payload as unknown[]) {
    const data = isFields(row) ? market(row) : null;
    const parsed = isFields(row) && isFields(data) ? quote(row, data) : null;
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

/** `/coins/markets` rows. */
export const parseCoinQuotes = (payload: unknown): MarketQuote[] => quotes(payload, (row) => row);

/** `/rwas/markets` rows: the asset, with the tokenized market's figures nested in it. */
export const parseAssetQuotes = (payload: unknown): MarketQuote[] => quotes(payload, (row) => row.tokenized_market_data);
