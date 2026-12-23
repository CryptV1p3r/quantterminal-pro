/**
 * Stands in for the sources of the heatmap (CoinGecko, and the iShares files the app's own server
 * hands out) with made-up companies' figures in the shape both answer in.
 */

import type { Page, Route } from '@playwright/test';

const CORS = { 'access-control-allow-origin': '*' };
const DATES = new Intl.DateTimeFormat('en-US', { month: 'short', day: '2-digit', year: 'numeric', timeZone: 'UTC' });

export interface Member {
  symbol: string;
  name: string;
  sector: string;
  /** Close of the last session and of the one before. */
  close: number;
  before: number;
  shares: number;
  /** Change over 24 h in percent of its tokenized share; absent when there is none. */
  live?: number;
}

/** An index of 22 members in 6 sectors; those without `live` have closing prices only. */
export const MEMBERS: readonly Member[] = [
  { symbol: 'NVDA', name: 'NVIDIA CORP', sector: 'Information Technology', close: 180, before: 176, shares: 250, live: 2.4 },
  { symbol: 'MSFT', name: 'MICROSOFT CORP', sector: 'Information Technology', close: 500, before: 505, shares: 78, live: -1.1 },
  { symbol: 'AAPL', name: 'APPLE INC', sector: 'Information Technology', close: 270, before: 269, shares: 150, live: 0.3 },
  { symbol: 'AVGO', name: 'BROADCOM INC', sector: 'Information Technology', close: 350, before: 361, shares: 48, live: -3.2 },
  { symbol: 'AMD', name: 'ADVANCED MICRO DEVICES INC', sector: 'Information Technology', close: 210, before: 200, shares: 17 },
  { symbol: 'CSCO', name: 'CISCO SYSTEMS INC', sector: 'Information Technology', close: 78, before: 78.4, shares: 40 },
  { symbol: 'GOOGL', name: 'ALPHABET INC CLASS A', sector: 'Communication', close: 310, before: 304, shares: 58, live: 1.9 },
  { symbol: 'META', name: 'META PLATFORMS INC CLASS A', sector: 'Communication', close: 660, before: 668, shares: 22, live: -1.4 },
  { symbol: 'NFLX', name: 'NETFLIX INC', sector: 'Communication', close: 95, before: 93, shares: 43 },
  { symbol: 'AMZN', name: 'AMAZON COM INC', sector: 'Consumer Discretionary', close: 228, before: 226, shares: 98, live: 0.8 },
  { symbol: 'TSLA', name: 'TESLA INC', sector: 'Consumer Discretionary', close: 480, before: 462, shares: 29, live: 4.1 },
  { symbol: 'HD', name: 'HOME DEPOT INC', sector: 'Consumer Discretionary', close: 350, before: 354, shares: 10 },
  { symbol: 'BRK B', name: 'BERKSHIRE HATHAWAY INC CLASS B', sector: 'Financials', close: 500, before: 498, shares: 19 },
  { symbol: 'JPM', name: 'JPMORGAN CHASE & CO', sector: 'Financials', close: 315, before: 311, shares: 28, live: 1.2 },
  { symbol: 'V', name: 'VISA INC CLASS A', sector: 'Financials', close: 350, before: 352, shares: 17 },
  { symbol: 'BAC', name: 'BANK OF AMERICA CORP', sector: 'Financials', close: 55, before: 54.2, shares: 68 },
  { symbol: 'LLY', name: 'ELI LILLY AND CO', sector: 'Health Care', close: 1_060, before: 1_032, shares: 8, live: 2.7 },
  { symbol: 'JNJ', name: 'JOHNSON & JOHNSON', sector: 'Health Care', close: 207, before: 208, shares: 24 },
  { symbol: 'UNH', name: 'UNITEDHEALTH GROUP INC', sector: 'Health Care', close: 330, before: 341, shares: 9, live: -3.4 },
  { symbol: 'XOM', name: 'EXXON MOBIL CORP', sector: 'Energy', close: 117, before: 119, shares: 43, live: -1.7 },
  { symbol: 'CVX', name: 'CHEVRON CORP', sector: 'Energy', close: 149, before: 150, shares: 17 },
  // Split four for one between the two sessions: no change can be told from its closes.
  { symbol: 'SPLT', name: 'SPLIT INC', sector: 'Energy', close: 25, before: 100, shares: 40 },
];

const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A holdings file of the members at their closes of `date`, or of the session before. */
export function holdingsFile(date: Date, which: 'close' | 'before', members: readonly Member[] = MEMBERS): string {
  const all = members.reduce((sum, m) => sum + m[which] * m.shares, 0);
  const rows = members.map((m) => {
    const shares = (which === 'before' && m.symbol === 'SPLT' ? m.shares / 4 : m.shares) * 1e6;
    const value = m[which] * shares;
    return [m.symbol, m.name, m.sector, 'Equity', money(value), ((m[which] * m.shares * 100) / all).toFixed(2), money(value), money(shares), money(m[which]), 'United States', 'NASDAQ', 'USD', '1.00', 'USD', '-'].map((x) => `"${x}"`).join(',');
  });
  return ['Sample index fund', `Fund Holdings as of,"${DATES.format(date)}"`, ' ', 'Ticker,Name,Sector,Asset Class,Market Value,Weight (%),Notional Value,Quantity,Price,Location,Exchange,Currency,FX Rate,Market Currency,Accrual Date', ...rows, ' ', '"Sample."'].join('\n');
}

const changes = (day: number) => ({
  price_change_percentage_1h_in_currency: day / 10,
  price_change_percentage_24h_in_currency: day,
  price_change_percentage_7d_in_currency: day * 2,
  price_change_percentage_30d_in_currency: day * 3,
  price_change_percentage_1y_in_currency: day * 12,
});

/** `/rwas/markets` rows for the members with a tokenized share. */
const shareRows = () =>
  MEMBERS.filter((m) => m.live !== undefined).map((m) => ({
    id: `${m.symbol.toLowerCase()}-token`,
    symbol: m.symbol.toLowerCase(),
    name: m.name.split(' ')[0],
    image: null,
    tokenized_market_data: { current_price: m.close * 1.01, market_cap: m.shares * 1e4, total_volume: m.shares * 1e3, ...changes(m.live as number) },
  }));

const FUNDS = ['iShares Core S&P 500 ETF', 'Vanguard Total Stock Market ETF', 'iShares 20+ Year Treasury Bond ETF', 'SPDR Gold Shares', 'iShares Bitcoin Trust ETF', 'ProShares UltraPro QQQ 3x', 'iShares MSCI Emerging Markets ETF', 'VanEck Semiconductor ETF'];
const fundRows = () =>
  FUNDS.map((name, i) => ({ id: `fund-${i}`, symbol: `fnd${i}`, name, image: null, tokenized_market_data: { current_price: 100 + i, market_cap: 1e8 / (i + 1), total_volume: 1e6 / (i + 1), ...changes(Math.sin(i * 1.3) * 3) } }));

/** Coins by market cap, with a change over 24 h of `sin(i × 1.7) × 6` percent. */
export const COINS = ['BTC', 'ETH', 'USDT', 'XRP', 'BNB', 'SOL', 'USDC', 'DOGE', 'ADA', 'TRX', 'LINK', 'AVAX', 'XLM', 'TON', 'SUI', 'DOT'];
const PEGGED = new Set(['USDT', 'USDC']);
export const coinChange = (i: number): number => Math.sin(i * 1.7) * 6;
const coinRows = () =>
  COINS.map((symbol, i) => ({
    id: { BTC: 'bitcoin', ETH: 'ethereum' }[symbol] ?? symbol.toLowerCase(),
    symbol: symbol.toLowerCase(),
    name: symbol,
    image: null,
    current_price: PEGGED.has(symbol) ? 1 : 1_000 / (i + 1),
    market_cap: 2e12 / (i + 1) ** 1.6,
    fully_diluted_valuation: 2.4e12 / (i + 1) ** 1.6,
    total_volume: 1e10 / (i + 1),
    ...changes(PEGGED.has(symbol) ? 0.01 : coinChange(i)),
  }));

export interface Feeds {
  /** Every request answered so far, by path and page. */
  asked: string[];
  /** While true, both sources are out of reach. */
  down: boolean;
}

/** Answers the heatmap's sources from the figures above; nothing reaches the network. */
export async function installFeeds(page: Page, date = new Date(Date.UTC(2026, 11, 21))): Promise<Feeds> {
  const feeds: Feeds = { asked: [], down: false };
  const answer = (route: Route, body: () => string, contentType: string) => {
    const { pathname, searchParams } = new URL(route.request().url());
    feeds.asked.push(`${pathname.split('/').slice(-2).join('/')}${searchParams.has('page') ? `?page=${searchParams.get('page')}` : ''}`);
    return feeds.down ? route.abort('internetdisconnected') : route.fulfill({ status: 200, contentType, headers: CORS, body: body() });
  };
  const json = (route: Route, rows: () => unknown[]) => answer(route, () => JSON.stringify(Number(new URL(route.request().url()).searchParams.get('page') ?? 1) === 1 ? rows() : []), 'application/json');
  await page.route('https://api.coingecko.com/api/v3/**', (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    return json(route, pathname.endsWith('/coins/markets') ? coinRows : searchParams.get('asset_type') === 'etf' ? fundRows : shareRows);
  });
  await page.route('**/feeds/ishares/*.csv', (route) =>
    answer(route, () => (route.request().url().includes('-before') ? holdingsFile(new Date(date.getTime() - 3 * 86_400_000), 'before') : holdingsFile(date, 'close')), 'text/csv'),
  );
  // The venues' market lists only decide which charts the tiles open: none here.
  await page.route('https://data-api.binance.vision/**', (route) => route.abort('internetdisconnected'));
  await page.route('https://api.hyperliquid.xyz/**', (route) => route.abort('internetdisconnected'));
  return feeds;
}
