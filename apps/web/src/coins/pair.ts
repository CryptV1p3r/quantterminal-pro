/** Which icons stand for an instrument: the coin it trades and, for a pair, what it is priced in. */

import sheet from './sheet.json' with { type: 'json' };

const COINS = sheet.coins.split(' ');
const FIAT = sheet.fiat.split(' ');
/** The country of each flag: those of the currencies in their order, then a few without a currency of their own. */
const FLAGS = sheet.flags.split(' ');
const COIN_AT = new Map(COINS.map((ticker, i) => [ticker, i]));
const FIAT_AT = new Map(FIAT.map((ticker, i) => [ticker, COINS.length + i]));
const FLAG_AT = new Map(FLAGS.map((country, i) => [country, COINS.length + i]));

export const SHEET_COLUMNS = sheet.columns;
export const SHEET_ROWS = Math.ceil((COINS.length + FLAGS.length) / sheet.columns);

/** Assets pairs are quoted in, the longest first so `FDUSD` is not read as `USD`. */
const QUOTES = ['FDUSD', 'RLUSD', 'USDT', 'USDC', 'TUSD', 'BUSD', 'XUSD', 'USD1', 'USDE', 'USDH', 'USDP', 'EURI', 'DAI', 'BTC', 'ETH', 'BNB', 'SOL', 'TRX', 'XRP', 'DOGE', ...FIAT].sort((a, b) => b.length - a.length);
/** Venues that list crypto only (Hyperliquid's builder dexes excepted, see {@link pairIcon}). */
const CRYPTO_VENUES = new Set(['binance', 'binanceusdm', 'binancecoinm', 'hyperliquid', 'coinbase', 'kraken', 'okx', 'bybit', 'bitget', 'bitfinex', 'bitstamp', 'kucoin', 'gate', 'gateio', 'mexc', 'deribit', 'dydx']);
/** Coins a builder dex can list beside its stocks and commodities; any other ticker there may be a company. */
const DEX_COINS = new Set(['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE', 'BNB', 'ZEC', 'LTC', 'SUI', 'PUMP', 'XMR']);

export interface PairIcon {
  /** Place of the base asset's icon on the sheet; `null` without one. */
  base: number | null;
  /** Place of the quote asset's icon, for a pair whose base has one. */
  quote: number | null;
  /** What the lettered mark of an instrument without an icon says. */
  letters: string;
}

/** Base and quote of a symbol: `BTC-USDT`, `ETH/BTC`, `BTCUSDT`; no quote for a perp such as `kPEPE`. */
export function splitPair(symbol: string): { base: string; quote: string | null } {
  const bare = symbol.replace(/^[a-z0-9]+:/, '').replace(/([-_./]?PERP|\.P)$/, '');
  const [first = '', second] = bare.split(/[-_/:]/);
  if (second !== undefined && first !== '') return { base: first, quote: second };
  for (const quote of QUOTES) {
    if (bare.length > quote.length && bare.endsWith(quote)) return { base: bare.slice(0, -quote.length), quote };
  }
  return { base: bare, quote: null };
}

/** `kPEPE`, `1000SATS`, `1MBABYDOGE` → the coin they are a multiple of. */
function coinAt(ticker: string): number | null {
  return COIN_AT.get(ticker) ?? COIN_AT.get(ticker.replace(/^(k|1000000|1000|1M)(?=[A-Z])/, '')) ?? null;
}

/** Place of a country's flag on the sheet (`US`, `EU`, `UK` or `GB`); `null` for one that is not on it. */
export const flagIcon = (country: string): number | null => FLAG_AT.get(country === 'UK' ? 'GB' : country) ?? null;

const cache = new Map<string, PairIcon>();

/**
 * Icons of `symbol@venue`. Coins are looked up only where the ticker surely names a coin: on a
 * crypto venue, for bars marked `CRYPTO`, or in a pair quoted in a crypto dollar. `GOLD` of a stock
 * exchange or a builder dex keeps its letters.
 */
export function pairIcon(instrument: string, assetClass?: string | null): PairIcon {
  const key = `${instrument}|${assetClass ?? ''}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  const [symbol = '', venue = ''] = instrument.split('@');
  const dex = /^[a-z0-9]+:/.test(symbol);
  const { base, quote } = splitPair(symbol);
  const crypto = !dex && (assetClass === 'CRYPTO' || CRYPTO_VENUES.has(venue) || (assetClass == null && quote !== null && /^(USDT|USDC|FDUSD|TUSD|BUSD)$/.test(quote)));
  // Two currencies are a forex pair whoever lists it.
  const forex = FIAT_AT.has(base) && ((quote !== null && FIAT_AT.has(quote)) || dex);
  const at = crypto || (dex && DEX_COINS.has(base)) ? (coinAt(base) ?? FIAT_AT.get(base) ?? null) : forex ? (FIAT_AT.get(base) ?? null) : null;
  const icon: PairIcon = {
    base: at,
    quote: at === null || quote === null ? null : (COIN_AT.get(quote) ?? FIAT_AT.get(quote) ?? null),
    letters: (at === null && quote !== null && !crypto && !forex ? symbol : base).replace(/^[a-z0-9]+:/, '').replace(/^k(?=[A-Z])/, '').slice(0, 2).toUpperCase(),
  };
  cache.set(key, icon);
  return icon;
}
