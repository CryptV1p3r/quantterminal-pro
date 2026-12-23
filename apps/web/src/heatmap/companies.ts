/**
 * Names and logos of companies and funds, read from the answers the heatmap keeps on this device.
 * Nothing is fetched for them: a list shows a share's logo once a map has been opened.
 */

import type { MarketQuote } from '@quantterminal/sdk';
import { useEffect, useSyncExternalStore } from 'react';

import { etfsFeed, fundFeed, marketFeeds, membersFeed, stocksFeed, type Feed, type FundId } from './feeds.ts';
import { properName, tickerOf, type Picture } from './model.ts';

/** Pages of 250 a map asks for: every tokenized ETF, every tokenized stock, the heaviest members of an index. */
export const ETF_PAGES = 2;
export const STOCK_PAGES = 4;
export const MEMBER_PAGES = 2;

const pages = <T>(count: number, feed: (page: number) => T): T[] => Array.from({ length: count }, (_, i) => feed(i + 1));
const FUNDS: readonly FundId[] = ['sp500', 'nasdaq100', 'sp100'];
/** Feeds with logos. Only their keys matter here, so the members need no list of symbols. */
const QUOTES: readonly Feed<MarketQuote[]>[] = [...FUNDS.flatMap((id) => pages(MEMBER_PAGES, (page) => membersFeed(`${id}:${page}`, []))), ...pages(STOCK_PAGES, stocksFeed), ...pages(ETF_PAGES, etfsFeed)];
const HOLDINGS = [...FUNDS, 'usmarket' as const].map(fundFeed);

export interface Company {
  name: string;
  image: Picture | null;
}

let known: { version: number; companies: ReadonlyMap<string, Company> } | null = null;

/** Every company seen in an answer so far, by ticker. */
export function companies(): ReadonlyMap<string, Company> {
  const version = marketFeeds.getVersion();
  if (known?.version === version) return known.companies;
  const map = new Map<string, Company>();
  for (const feed of HOLDINGS) {
    for (const h of marketFeeds.read(feed).value?.holdings ?? []) if (!map.has(tickerOf(h.symbol))) map.set(tickerOf(h.symbol), { name: properName(h.name), image: null });
  }
  for (const feed of QUOTES) {
    for (const q of marketFeeds.read(feed).value ?? []) {
      const ticker = tickerOf(q.symbol);
      const company = map.get(ticker);
      if (company === undefined) map.set(ticker, { name: q.name, image: q.image === null ? null : { url: q.image, framed: true } });
      else if (company.image === null && q.image !== null) map.set(ticker, { ...company, image: { url: q.image, framed: true } });
    }
  }
  // A company keeps its object while nothing about it changed, so its marks are not drawn again.
  for (const [ticker, company] of map) {
    const before = known?.companies.get(ticker);
    if (before !== undefined && before.name === company.name && before.image?.url === company.image?.url) map.set(ticker, before);
  }
  known = { version, companies: map };
  return map;
}

let recalled = false;

/** The company behind a ticker, if a map has shown it; `null` asks for none. */
export function useCompany(symbol: string | null): Company | null {
  const ticker = symbol === null ? null : tickerOf(symbol.replace(/^[a-z0-9]+:/, ''));
  useEffect(() => {
    if (ticker === null || recalled) return;
    recalled = true;
    for (const feed of [...HOLDINGS, ...QUOTES]) void marketFeeds.recall(feed);
  }, [ticker]);
  return useSyncExternalStore(marketFeeds.subscribe, () => (ticker === null ? null : (companies().get(ticker) ?? null)));
}
