/** Gathers what a map shows: asks the feeds it needs while it is on screen and builds its tiles from their answers. */

import { QUOTES_PER_PAGE, type BarSeriesSummary, type FundHoldings, type MarketQuote, type MarketStore, type SnapshotRow } from '@quantterminal/sdk';
import type { LiveMarketInfo } from '@quantterminal/sdk/live';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useMarketList } from '../live/useMarketList.ts';
import { ClosesStore } from './closes.ts';
import { companies, ETF_PAGES, MEMBER_PAGES, STOCK_PAGES } from './companies.ts';
import { coinsFeed, deviceCache, earlierFundFeed, etfsFeed, fundFeed, marketFeeds, membersFeed, QUOTES_TTL_MS, stocksFeed, type Feed, type FundId } from './feeds.ts';
import { keepCoins } from './keep.ts';
import { ChartFinder, coinTiles, etfTiles, indexTiles, marketTiles, ownTiles, storedTiles, tickerOf, venueTiles, type MapData, type MapFilters, type MapView, type Picture, type Tile } from './model.ts';

/** Pages of 250: the coins worth a tile. */
const COIN_PAGES = 2;

const FUNDS: ReadonlySet<string> = new Set<FundId>(['sp500', 'sp100', 'nasdaq100', 'usmarket']);
const isFund = (universe: string): universe is FundId => FUNDS.has(universe);

const closes = new ClosesStore(deviceCache());

export interface MapInputs {
  /** Fetches while true: the page is on screen. */
  active: boolean;
  summaries: ReadonlyMap<string, BarSeriesSummary>;
  watched: readonly string[];
  store: MarketStore | null;
  /** Bumped when the lake's market tables change. */
  version: number;
}

export interface MapState {
  /** `null` until there is something to draw. */
  data: MapData | null;
  /** When the oldest figures on the map were fetched, epoch ms. */
  at: number | null;
  /** The session of the closing prices used, epoch ms. */
  closesOf: number | null;
  loading: boolean;
  /** CoinGecko asked for a pause until then, epoch ms. */
  waitingUntil: number | null;
  error: string | null;
  /** The members of the index are missing, which a holdings file from iShares would bring. */
  wantsFile: boolean;
  source: string;
  refresh: () => void;
}

/** An index as `quantterminal market sp500` or an imported file left it in the lake. */
function fundOfRows(rows: readonly SnapshotRow[]): FundHoldings | null {
  if (rows.length === 0) return null;
  const all = rows.reduce((sum, r) => sum + r.weight, 0);
  return {
    fund: 'S&P 500',
    asOf: rows[0]?.as_of ?? null,
    holdings: rows.map((r) => ({ symbol: r.symbol, name: r.name, sector: r.sector, weight: all > 0 ? r.weight / all : 0, value: null, price: r.price })),
  };
}

/** The feeds a map draws from; the prices of an index can only be asked for once its members are known. */
function feedsOf(universe: string, fund: FundHoldings | null): Feed<MarketQuote[]>[] {
  const pages = (count: number, feed: (page: number) => Feed<MarketQuote[]>) => Array.from({ length: count }, (_, i) => feed(i + 1));
  if (universe === 'coins') return pages(COIN_PAGES, coinsFeed);
  if (universe === 'etfs') return pages(ETF_PAGES, etfsFeed);
  if (universe === 'usmarket') return pages(STOCK_PAGES, stocksFeed);
  if (!isFund(universe) || fund === null) return [];
  const members = [...fund.holdings].sort((a, b) => b.weight - a.weight).map((h) => h.symbol.replace(/[ /]/, '.'));
  return pages(Math.min(MEMBER_PAGES, Math.ceil(members.length / QUOTES_PER_PAGE)), (page) => membersFeed(`${universe}:${page}`, members.slice((page - 1) * QUOTES_PER_PAGE, page * QUOTES_PER_PAGE)));
}

const SOURCES: Record<string, string> = { coins: 'CoinGecko', etfs: 'CoinGecko', binance: 'Binance', hyperliquid: 'Hyperliquid', mine: 'Your saved bars and the exchanges' };
const NO_ROWS: readonly SnapshotRow[] = [];
const NO_MARKETS: readonly LiveMarketInfo[] = [];

export function useMapData(view: MapView, filters: MapFilters, { active, summaries, watched, store, version }: MapInputs): MapState {
  const feedsVersion = useSyncExternalStore(marketFeeds.subscribe, marketFeeds.getVersion);
  const sessions = useSyncExternalStore(closes.subscribe, closes.sessions);
  const { universe } = view;

  // Snapshots kept in the lake: maps of their own, and the members of the S&P 500 where iShares cannot be asked.
  const storedName = universe.startsWith('stored:') ? universe.slice('stored:'.length) : universe === 'sp500' ? 'sp500' : null;
  const [stored, setStored] = useState<{ name: string; rows: readonly SnapshotRow[] } | null>(null);
  const [storeError, setStoreError] = useState<string | null>(null);
  useEffect(() => {
    if (store === null || storedName === null) return undefined;
    let live = true;
    store
      .snapshot(storedName)
      .then((rows) => live && (setStored({ name: storedName, rows }), setStoreError(null)))
      .catch((e: unknown) => live && setStoreError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [store, storedName, version]);
  const storedRows = stored !== null && stored.name === storedName ? stored.rows : NO_ROWS;

  const fundState = isFund(universe) ? marketFeeds.read(fundFeed(universe)) : null;
  const fund = useMemo(() => fundState?.value ?? (universe === 'sp500' ? fundOfRows(storedRows) : null), [fundState?.value, universe, storedRows]);
  const feeds = useMemo(() => feedsOf(universe, fund), [universe, fund]);

  // Exchange markets: a map of their own, and the charts the other tiles open.
  const binance = useMarketList('binance', active);
  const hyperliquid = useMarketList('hyperliquid', active);

  const ask = useCallback(
    (force: boolean) => {
      if (isFund(universe)) {
        void marketFeeds.ensure(fundFeed(universe), force);
        void marketFeeds.ensure(earlierFundFeed(universe));
      }
      for (const feed of feeds) void marketFeeds.ensure(feed, force);
    },
    [universe, feeds],
  );
  useEffect(() => {
    if (!active) return undefined;
    ask(false);
    // A hidden window asks for nothing; it catches up when it is looked at again.
    const refresh = () => document.visibilityState === 'visible' && ask(false);
    const timer = window.setInterval(refresh, QUOTES_TTL_MS / 5);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active, ask]);

  const earlier = isFund(universe) ? marketFeeds.read(earlierFundFeed(universe)).value : null;
  useEffect(() => {
    const funds = [earlier, fundState?.value ?? null].filter((f): f is FundHoldings => f !== null);
    if (funds.length > 0) void closes.add(funds);
  }, [earlier, fundState?.value]);

  const states = feeds.map((feed) => marketFeeds.read(feed));
  const quotes = useMemo(() => states.flatMap((s) => s.value ?? []), [feedsVersion, feeds]);
  const quotedAt = states[0]?.at ?? null;
  useEffect(() => {
    if (store !== null && universe === 'coins' && quotedAt !== null) void keepCoins(store, quotes, quotedAt).catch(() => undefined);
  }, [store, universe, quotedAt]);
  const markets = useMemo(() => [...(binance.markets ?? NO_MARKETS), ...(hyperliquid.markets ?? NO_MARKETS)], [binance.markets, hyperliquid.markets]);
  const charts = useMemo(() => new ChartFinder(markets, [...summaries].map(([instrument, s]) => ({ instrument, assetClass: s.assetClass }))), [markets, summaries]);
  const pictures = useMemo(() => picturesOf(feedsVersion), [feedsVersion]);

  const data = useMemo((): MapData | null => {
    const isShare = (instrument: string) => /:/.test(instrument) || summaries.get(instrument)?.assetClass === 'EQUITY';
    if (isFund(universe)) {
      if (fund === null || (quotes.length === 0 && sessions.length < 2)) return null;
      return universe === 'usmarket' ? marketTiles(view, fund, quotes, sessions, filters, charts) : indexTiles(view, fund, quotes, sessions, filters, charts);
    }
    if (universe === 'coins') return quotes.length === 0 ? null : coinTiles(view, quotes, filters, charts);
    if (universe === 'etfs') return quotes.length === 0 ? null : etfTiles(view, quotes, filters, charts);
    if (universe === 'binance' || universe === 'hyperliquid') {
      const list = universe === 'binance' ? binance.markets : hyperliquid.markets;
      return list === null ? null : withPictures(venueTiles(view, list, filters), pictures, isShare);
    }
    if (universe === 'mine') {
      const index = new Map(markets.map((m) => [`${m.symbol}@${m.venue}`, m]));
      return withPictures(ownTiles(view, summaries, watched, (i) => index.get(i) ?? null), pictures, isShare);
    }
    return stored === null ? null : storedTiles(view, storedRows, (symbol) => (summaries.has(symbol) ? symbol : (charts.share(symbol) ?? charts.coin(symbol))));
  }, [universe, view, filters, fund, quotes, sessions, charts, binance.markets, hyperliquid.markets, markets, pictures, summaries, watched, stored, storedRows]);

  const lists = universe === 'binance' ? [binance] : universe === 'hyperliquid' ? [hyperliquid] : universe === 'mine' ? [binance, hyperliquid] : [];
  const times = [...states.map((s) => s.at), ...lists.map((l) => l.fetchedMs), ...(storedRows[0] === undefined || !universe.startsWith('stored:') ? [] : [storedRows[0].as_of])].filter((t): t is number => t !== null);
  const errors = [fund === null ? (fundState?.error ?? null) : null, ...states.map((s) => s.error), ...lists.map((l) => l.error), universe.startsWith('stored:') ? storeError : null].filter((e): e is string => e !== null);

  return {
    data,
    at: times.length === 0 ? null : Math.min(...times),
    closesOf: data?.tiles.find((t) => t.closedAt !== null)?.closedAt ?? null,
    loading: (fundState?.loading ?? false) || states.some((s) => s.loading) || lists.some((l) => l.loading),
    waitingUntil: marketFeeds.waitingUntil,
    error: errors[0] ?? null,
    wantsFile: isFund(universe) && fund === null && fundState !== null && fundState.error !== null,
    source: isFund(universe) ? 'CoinGecko and iShares' : (SOURCES[universe] ?? 'Snapshot in the lake'),
    refresh: () => {
      ask(true);
      for (const list of lists) list.refresh();
    },
  };
}

/** Logos seen in any answer so far, for the markets whose own source gives none. */
function picturesOf(_version: number): { coins: (ticker: string) => Picture | null; shares: (ticker: string) => Picture | null } {
  const coins = new Map<string, Picture>();
  for (let page = 1; page <= COIN_PAGES; page += 1) {
    for (const q of marketFeeds.read(coinsFeed(page)).value ?? []) if (q.image !== null && !coins.has(tickerOf(q.symbol))) coins.set(tickerOf(q.symbol), { url: q.image, framed: false });
  }
  const shares = companies();
  return { coins: (ticker) => coins.get(ticker) ?? null, shares: (ticker) => shares.get(ticker)?.image ?? null };
}

function withPictures(data: MapData, { coins, shares }: ReturnType<typeof picturesOf>, isShare: (instrument: string) => boolean): MapData {
  const pictureOf = (tile: Tile): Picture | null => (isShare(tile.instrument ?? '') ? shares : coins)(tickerOf(tile.label.replace(/^k(?=[A-Z])/, '').replace(/(?:USDT|USDC|USD)$/, '')));
  return { ...data, tiles: data.tiles.map((tile) => (tile.image === null ? { ...tile, image: pictureOf(tile) } : tile)) };
}
