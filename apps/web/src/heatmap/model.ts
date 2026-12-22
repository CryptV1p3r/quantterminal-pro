/**
 * The tiles of a heatmap: which markets a map holds, how large each is, what its colour stands
 * for and the group it belongs to. Built from quotes, fund holdings, the venues' market lists and
 * the lake; nothing here fetches or draws.
 */

import type { BarSeriesSummary, FundHoldings, MarketQuote, QuoteWindow, SnapshotRow } from '@quantterminal/sdk';
import type { LiveMarketInfo } from '@quantterminal/sdk/live';

import { closingChange, type Session } from './closes.ts';
import type { FundId } from './feeds.ts';
import { categoryOf, isCoin, isPegged } from './coins.ts';
import { assetClassOf, issuerOf } from './etfs.ts';
import type { Steps } from './scale.ts';

export type MapKind = 'stocks' | 'crypto' | 'etfs' | 'exchange' | 'mine';
/** `stored:<universe>` is a snapshot kept in the lake (imported, or written by `quantterminal market`). */
export type UniverseId = FundId | 'coins' | 'etfs' | 'binance' | 'hyperliquid' | 'mine' | `stored:${string}`;
export type SizeId = 'cap' | 'diluted' | 'volume' | 'interest' | 'equal';
export type ColorId = QuoteWindow | 'funding';
export type GroupId = 'sector' | 'category' | 'class' | 'issuer' | 'dex' | 'none';

export interface MapView {
  universe: UniverseId;
  size: SizeId;
  color: ColorId;
  group: GroupId;
}

/** A tile's logo. Pictures of tokenized shares carry a frame of their issuer's around the logo, which is cut off. */
export interface Picture {
  url: string;
  framed: boolean;
}

export interface Tile {
  /** Unique within the map. */
  id: string;
  /** Written on the tile: `AAPL`, `BTC`. */
  label: string;
  name: string;
  group: string;
  /** Its area; the unit does not matter. */
  size: number;
  /** What the colour stands for, as a fraction; `null` when nothing is known. */
  value: number | null;
  price: number | null;
  /** Fractions, for the windows the source gives. */
  change: Partial<Record<QuoteWindow, number | null>>;
  /** Dollar figures and rates for the card and the table. */
  cap: number | null;
  volume: number | null;
  interest: number | null;
  /** Yearly funding rate, a fraction. */
  funding: number | null;
  /** Share of the index, a fraction. */
  weight: number | null;
  /** The session `price` and `change` are the closes of, epoch ms; `null` for a live price. */
  closedAt: number | null;
  image: Picture | null;
  /** `symbol@venue` of the chart it opens, or `null` when no source here has bars of it. */
  instrument: string | null;
}

export interface MapData {
  tiles: Tile[];
  /** Markets left out because no live price of them is known, and what they weigh (a fraction of the whole). */
  unpriced: { count: number; share: number };
  /** Markets left out by a filter that is on. */
  hidden: number;
}

export interface MapFilters {
  /** Shows members without a live price as grey tiles. */
  unpriced: boolean;
  /** Shows coins that are made to hold a value. */
  pegged: boolean;
  /** Shows Bitcoin, which takes half of a map by market cap. */
  bitcoin: boolean;
}

const CHANGES: readonly ColorId[] = ['1h', '24h', '7d', '30d', '1y'];
export const SIZE_LABELS: Record<SizeId, string> = { cap: 'Market cap', diluted: 'Fully diluted value', volume: 'Volume 24h', interest: 'Open interest', equal: 'All the same size' };
export const COLOR_LABELS: Record<ColorId, string> = { '1h': 'Change 1h, %', '24h': 'Change 24h, %', '7d': 'Change 7 days, %', '30d': 'Change 30 days, %', '1y': 'Change 1 year, %', funding: 'Funding, % a year' };
export const GROUP_LABELS: Record<GroupId, string> = { sector: 'Sector', category: 'Category', class: 'Asset class', issuer: 'Issuer', dex: 'Exchange', none: 'No groups' };
export const KIND_LABELS: Record<MapKind, string> = { stocks: 'Stock heatmap', crypto: 'Crypto heatmap', etfs: 'ETF heatmap', exchange: 'Exchange heatmap', mine: 'My symbols' };

export interface Universe {
  id: UniverseId;
  kind: MapKind;
  label: string;
  sizes: readonly SizeId[];
  colors: readonly ColorId[];
  groups: readonly GroupId[];
}

export const UNIVERSES: readonly Universe[] = [
  { id: 'sp500', kind: 'stocks', label: 'S&P 500', sizes: ['cap', 'volume', 'equal'], colors: CHANGES, groups: ['sector', 'none'] },
  { id: 'nasdaq100', kind: 'stocks', label: 'Nasdaq 100', sizes: ['cap', 'volume', 'equal'], colors: CHANGES, groups: ['sector', 'none'] },
  { id: 'sp100', kind: 'stocks', label: 'S&P 100', sizes: ['cap', 'volume', 'equal'], colors: CHANGES, groups: ['sector', 'none'] },
  { id: 'usmarket', kind: 'stocks', label: 'All US stocks', sizes: ['cap', 'volume', 'equal'], colors: CHANGES, groups: ['sector', 'none'] },
  { id: 'coins', kind: 'crypto', label: 'Crypto coins', sizes: ['cap', 'diluted', 'volume', 'equal'], colors: CHANGES, groups: ['none', 'category'] },
  { id: 'etfs', kind: 'etfs', label: 'US ETFs', sizes: ['cap', 'volume', 'equal'], colors: CHANGES, groups: ['class', 'issuer', 'none'] },
  { id: 'binance', kind: 'exchange', label: 'Binance spot', sizes: ['volume', 'equal'], colors: ['24h'], groups: ['none'] },
  { id: 'hyperliquid', kind: 'exchange', label: 'Hyperliquid perps', sizes: ['volume', 'interest', 'equal'], colors: ['24h', 'funding'], groups: ['dex', 'none'] },
  { id: 'mine', kind: 'mine', label: 'Saved and watched', sizes: ['volume', 'equal'], colors: ['24h'], groups: ['class', 'none'] },
];

const STORED_LABELS: Record<string, string> = { sp500: 'S&P 500 file', crypto: 'Crypto file' };

/** The definition of `id`; a stored snapshot is described on the spot. */
export function universeOf(id: UniverseId): Universe {
  const known = UNIVERSES.find((u) => u.id === id);
  if (known !== undefined) return known;
  const name = id.slice('stored:'.length);
  return { id, kind: 'mine', label: STORED_LABELS[name] ?? name, sizes: ['cap', 'volume', 'equal'], colors: ['24h'], groups: ['sector', 'none'] };
}

/** `view` with every choice its universe does not offer put back to the universe's first one. */
export function fitView(view: MapView): MapView {
  const u = universeOf(view.universe);
  const pick = <T>(value: T, offered: readonly T[]) => (offered.includes(value) ? value : (offered[0] as T));
  const color = u.colors.includes(view.color) ? view.color : '24h';
  return { universe: view.universe, size: pick(view.size, u.sizes), color, group: pick(view.group, u.groups) };
}

export const firstView = (id: UniverseId): MapView => fitView({ universe: id, size: 'cap', color: '24h', group: 'sector' });

const STOCK_STEPS: Record<QuoteWindow, Steps> = { '1h': [0.003, 0.007, 0.012], '24h': [0.01, 0.02, 0.03], '7d': [0.02, 0.05, 0.08], '30d': [0.04, 0.08, 0.15], '1y': [0.1, 0.3, 0.6] };
const COIN_STEPS: Record<QuoteWindow, Steps> = { '1h': [0.005, 0.015, 0.03], '24h': [0.01, 0.04, 0.08], '7d': [0.03, 0.08, 0.15], '30d': [0.1, 0.2, 0.4], '1y': [0.25, 0.5, 0.8] };
const FUNDING_STEPS: Steps = [0.25, 0.6, 1.2];

/** The thresholds of the colour scale for what a map shows. */
export function stepsOf(view: MapView): Steps {
  if (view.color === 'funding') return FUNDING_STEPS;
  const { kind } = universeOf(view.universe);
  return (kind === 'stocks' || kind === 'etfs' ? STOCK_STEPS : COIN_STEPS)[view.color];
}

// -- which chart a tile opens ----------------------------------------------------------------------

const DOLLARS = new Set(['USDT', 'USDC', 'FDUSD', 'USD1', 'USD']);

/** The ticker an instrument trades: `AAPL@nasdaq` → AAPL, `BTCUSDT@binance` → BTC. */
export function baseOf(instrument: string): string {
  const symbol = (instrument.split('@')[0] ?? '').toUpperCase();
  const base = symbol.replace(/[-/]?(USDT|USDC|USD|PERP)$/, '');
  return base === '' ? symbol : base;
}

/**
 * Finds the chart of a coin or a share. A coin's live pair comes before saved bars, which may have
 * ended long ago; a share's saved bars come before a perp that only follows it.
 */
export class ChartFinder {
  private readonly coins = new Map<string, string>();
  private readonly shares = new Map<string, string>();

  /** `markets` with the largest first, as the venues' lists are. */
  constructor(markets: readonly LiveMarketInfo[], saved: readonly { instrument: string; assetClass: string }[] = []) {
    const put = (map: Map<string, string>, ticker: string, m: LiveMarketInfo) => {
      if (!map.has(ticker)) map.set(ticker, `${m.symbol}@${m.venue}`);
    };
    const putSaved = (map: Map<string, string>, wanted: string) => {
      for (const { instrument, assetClass } of saved) {
        const ticker = tickerOf(baseOf(instrument));
        if (assetClass === wanted && !map.has(ticker)) map.set(ticker, instrument);
      }
    };
    putSaved(this.shares, 'EQUITY');
    // Spot pairs come first: their history reaches further back than a perp's.
    for (const m of markets) if (m.venue === 'binance' && DOLLARS.has(m.quote)) put(this.coins, m.base.toUpperCase(), m);
    for (const m of markets) {
      if (m.venue !== 'hyperliquid') continue;
      if (m.dex === null) put(this.coins, m.base.replace(/^k(?=[A-Z])/, '').toUpperCase(), m);
      else put(this.shares, tickerOf(m.base), m);
    }
    putSaved(this.coins, 'CRYPTO');
  }

  coin(symbol: string): string | null {
    return this.coins.get(symbol.toUpperCase()) ?? null;
  }

  share(symbol: string): string | null {
    return this.shares.get(tickerOf(symbol)) ?? null;
  }
}

/** `BRK B`, `BRK.B`, `brk.b`, `BRKB` → `BRKB`: one spelling for the tickers of every source. */
export const tickerOf = (symbol: string): string => symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');

// -- tiles -----------------------------------------------------------------------------------------

const NO_CHANGE: Tile['change'] = {};
const BARE = { price: null, change: NO_CHANGE, cap: null, volume: null, interest: null, funding: null, weight: null, closedAt: null, image: null, instrument: null } as const;

/** Sizes a tile by `view.size`; `null` when the figure is missing. */
function sizeFrom(view: MapView, figures: Partial<Record<SizeId, number | null>>): number | null {
  if (view.size === 'equal') return 1;
  const size = figures[view.size] ?? null;
  return size !== null && size > 0 ? size : null;
}

const changeOf = (view: MapView, change: Tile['change']): number | null => (view.color === 'funding' ? null : (change[view.color] ?? null));

/**
 * Whether a quote is live. A tokenized share nobody trades keeps its last price for months, and
 * the source then gives no 24 h change: its longer changes are old too.
 */
const isLive = (q: MarketQuote | undefined): boolean => q !== undefined && q.price !== null && q.change['24h'] !== null;

/** Quotes by ticker; of two assets with one ticker the more traded counts. */
export function byTicker(quotes: readonly MarketQuote[]): Map<string, MarketQuote> {
  const map = new Map<string, MarketQuote>();
  for (const q of quotes) {
    const ticker = tickerOf(q.symbol);
    const known = map.get(ticker);
    if (known === undefined || (q.volume ?? 0) > (known.volume ?? 0)) map.set(ticker, q);
  }
  return map;
}

const SMALL_WORDS = /^(?:Of|And|The|For|In)$/;
/** `NVIDIA CORP` → `Nvidia Corp`: names from holdings files are upper case. */
export const properName = (name: string): string =>
  name === name.toUpperCase()
    ? name.toLowerCase().replace(/(^|[\s&/.-])([a-z])/g, (_, before: string, letter: string) => before + letter.toUpperCase()).replace(/ (\S+)(?= )/g, (whole, word: string) => (SMALL_WORDS.test(word) ? ` ${word.toLowerCase()}` : whole)).replace(/\b[a-z]{1,2}&[a-z]{1,2}\b/gi, (initials) => initials.toUpperCase())
    : name;

const SECTOR_NAMES: Record<string, string> = { 'Information Technology': 'Technology', Communication: 'Communication', 'Consumer Discretionary': 'Consumer goods', 'Consumer Staples': 'Consumer staples', 'Health Care': 'Health care', 'Real Estate': 'Real estate' };

/**
 * Members of an index, sized by what the index fund holds of them and coloured by their live price;
 * those without one by the closing prices of the last sessions.
 */
export function indexTiles(view: MapView, fund: FundHoldings, quotes: readonly MarketQuote[], closes: readonly Session[], filters: MapFilters, charts: ChartFinder): MapData {
  const live = byTicker(quotes);
  const all = fund.holdings.reduce((sum, h) => sum + (h.value ?? h.weight), 0);
  const data: MapData = { tiles: [], unpriced: { count: 0, share: 0 }, hidden: 0 };
  for (const h of fund.holdings) {
    const held = h.value ?? h.weight;
    const quote = live.get(tickerOf(h.symbol));
    const q = isLive(quote) ? quote : undefined;
    const closing = q === undefined ? closingChange(closes, h.symbol) : null;
    if (q === undefined && closing === null) {
      data.unpriced.count += 1;
      data.unpriced.share += all > 0 ? held / all : 0;
      if (!filters.unpriced) continue;
    }
    const size = sizeFrom(view, { cap: held, volume: q?.volume ?? null });
    if (size === null) continue;
    data.tiles.push({
      ...BARE,
      id: h.symbol,
      label: h.symbol.replace(' ', '.'),
      name: q?.name ?? properName(h.name),
      group: view.group === 'none' ? '' : (SECTOR_NAMES[h.sector] ?? h.sector),
      size,
      value: changeOf(view, q?.change ?? closing?.change ?? NO_CHANGE),
      price: q?.price ?? closing?.price ?? h.price,
      change: q?.change ?? closing?.change ?? NO_CHANGE,
      volume: q?.volume ?? null,
      closedAt: q === undefined ? (closing?.date ?? null) : null,
      weight: all > 0 ? held / all : null,
      image: pictureOf(quote, true),
      instrument: charts.share(h.symbol),
    });
  }
  return data;
}

/** Every US stock with a price; those outside the fund (foreign listings, private companies) have no size by market cap. */
export function marketTiles(view: MapView, fund: FundHoldings, quotes: readonly MarketQuote[], closes: readonly Session[], filters: MapFilters, charts: ChartFinder): MapData {
  const priced = byTicker(quotes.filter(isLive));
  const held = indexTiles(view, fund, quotes, closes, filters, charts);
  if (view.size === 'cap') return held;
  const known = new Set(fund.holdings.map((h) => tickerOf(h.symbol)));
  for (const [ticker, q] of priced) {
    const size = sizeFrom(view, { volume: q.volume });
    if (known.has(ticker) || size === null) continue;
    held.tiles.push({ ...quoteTile(view, q, size, charts.share(q.symbol)), group: view.group === 'none' ? '' : 'Other listings' });
  }
  return held;
}

const pictureOf = (q: MarketQuote | undefined, framed: boolean): Picture | null => (q === undefined || q.image === null ? null : { url: q.image, framed });

const quoteTile = (view: MapView, q: MarketQuote, size: number, instrument: string | null, framed = true): Tile => ({
  ...BARE,
  id: q.id,
  label: q.symbol,
  name: q.name,
  group: '',
  size,
  value: changeOf(view, q.change),
  price: q.price,
  change: q.change,
  cap: q.marketCap,
  volume: q.volume,
  image: pictureOf(q, framed),
  instrument,
});

export function coinTiles(view: MapView, quotes: readonly MarketQuote[], filters: MapFilters, charts: ChartFinder): MapData {
  const data: MapData = { tiles: [], unpriced: { count: 0, share: 0 }, hidden: 0 };
  const seen = new Set<string>();
  for (const q of quotes) {
    // Two pages fetched a minute apart can both hold the coin at their border.
    if (seen.has(q.id) || !isCoin(q.id)) continue;
    seen.add(q.id);
    const pegged = isPegged(q);
    if ((pegged && !filters.pegged) || (q.id === 'bitcoin' && !filters.bitcoin)) {
      data.hidden += 1;
      continue;
    }
    const size = sizeFrom(view, { cap: q.marketCap, diluted: q.dilutedCap ?? q.marketCap, volume: q.volume });
    if (size === null) continue;
    data.tiles.push({ ...quoteTile(view, q, size, charts.coin(q.symbol), false), group: view.group === 'none' ? '' : pegged ? 'Stable' : categoryOf(q.id) });
  }
  return data;
}

export function etfTiles(view: MapView, quotes: readonly MarketQuote[], filters: MapFilters, charts: ChartFinder): MapData {
  const data: MapData = { tiles: [], unpriced: { count: 0, share: 0 }, hidden: 0 };
  const all = quotes.reduce((sum, q) => sum + (q.marketCap ?? 0), 0);
  const seen = new Set<string>();
  for (const q of quotes) {
    if (seen.has(q.id)) continue;
    seen.add(q.id);
    if (!isLive(q)) {
      data.unpriced.count += 1;
      data.unpriced.share += all > 0 ? (q.marketCap ?? 0) / all : 0;
      if (!filters.unpriced) continue;
    }
    const size = sizeFrom(view, { cap: q.marketCap, volume: q.volume });
    if (size === null) continue;
    data.tiles.push({ ...quoteTile(view, q, size, charts.share(q.symbol)), group: view.group === 'class' ? assetClassOf(q.name) : view.group === 'issuer' ? issuerOf(q.name) : '' });
  }
  return data;
}

const HOURS_A_YEAR = 24 * 365;
/** Dollar and euro coins Binance lists as a base (`USDCUSDT`). */
const PEGGED_BASES = /^(?:FDUSD|TUSD|USD[A-Z0-9]{1,2}|[BXR]?USD|RLUSD|EURI|AEUR|EUR|BFUSD|DAI|PYUSD)$/;

function marketTile(view: MapView, m: LiveMarketInfo, size: number): Tile {
  const change = { '24h': m.changePct === null ? null : m.changePct / 100 };
  const funding = m.funding === null ? null : m.funding * HOURS_A_YEAR;
  return {
    ...BARE,
    id: `${m.symbol}@${m.venue}`,
    label: m.base.replace(/^[a-z0-9]+:/, ''),
    name: m.venue === 'binance' ? `${m.base} / ${m.quote}` : `${m.symbol} perpetual`,
    group: '',
    size,
    value: view.color === 'funding' ? funding : changeOf(view, change),
    price: m.price,
    change,
    volume: m.volumeUsd,
    interest: m.openInterestUsd,
    funding,
    instrument: `${m.symbol}@${m.venue}`,
  };
}

/** One tile per market of a live venue; on Binance per coin, by its most traded dollar pair. */
export function venueTiles(view: MapView, markets: readonly LiveMarketInfo[], filters: MapFilters): MapData {
  const data: MapData = { tiles: [], unpriced: { count: 0, share: 0 }, hidden: 0 };
  const seen = new Set<string>();
  for (const m of markets) {
    if (m.venue === 'binance') {
      if (!DOLLARS.has(m.quote) || seen.has(m.base)) continue;
      seen.add(m.base);
      if (!filters.pegged && PEGGED_BASES.test(m.base)) {
        data.hidden += 1;
        continue;
      }
    }
    if (m.changePct === null && view.color !== 'funding') continue;
    const size = sizeFrom(view, { volume: m.volumeUsd, interest: m.openInterestUsd });
    if (size === null) continue;
    data.tiles.push({ ...marketTile(view, m, size), group: view.group === 'dex' ? (m.dex === null ? 'Hyperliquid' : `${m.dex} dex`) : '' });
  }
  return data;
}

const CLASS_NAMES: Record<string, string> = { CRYPTO: 'Crypto', EQUITY: 'Stocks', FX: 'Forex', FUTURES: 'Futures', OPTIONS: 'Options' };

/**
 * The saved series and the watchlist. A market the venues list right now is shown with the venue's
 * figures; the rest with what the lake holds, its last close against the close a day before.
 */
export function ownTiles(view: MapView, summaries: ReadonlyMap<string, BarSeriesSummary>, watched: readonly string[], marketOf: (instrument: string) => LiveMarketInfo | null): MapData {
  const tiles: Tile[] = [];
  for (const instrument of [...new Set([...summaries.keys(), ...watched])].sort()) {
    const summary = summaries.get(instrument);
    const market = marketOf(instrument);
    const group = view.group === 'none' ? '' : (CLASS_NAMES[summary?.assetClass ?? 'CRYPTO'] ?? 'Other');
    if (market !== null && market.changePct !== null) {
      const size = sizeFrom(view, { volume: market.volumeUsd });
      if (size !== null) tiles.push({ ...marketTile(view, market, size), label: instrument.split('@')[0] ?? instrument, group });
    } else if (summary !== undefined) {
      const base = summary.day.referenceClose ?? summary.firstOpen;
      const change = { '24h': base === 0 ? null : (summary.lastClose - base) / Math.abs(base) };
      const size = sizeFrom(view, { volume: summary.day.traded });
      if (size !== null) {
        tiles.push({ ...BARE, id: instrument, label: instrument.split('@')[0] ?? instrument, name: instrument, group, size, value: changeOf(view, change), price: summary.lastClose, change, volume: summary.day.traded, instrument });
      }
    }
  }
  return { tiles, unpriced: { count: 0, share: 0 }, hidden: 0 };
}

export function storedTiles(view: MapView, rows: readonly SnapshotRow[], chartOf: (symbol: string) => string | null): MapData {
  const tiles: Tile[] = [];
  for (const r of rows) {
    const size = sizeFrom(view, { cap: r.weight, volume: r.volume });
    if (size === null) continue;
    const change = { '24h': r.change_pct };
    tiles.push({ ...BARE, id: r.symbol, label: r.symbol.split('@')[0] ?? r.symbol, name: r.name, group: view.group === 'none' ? '' : r.sector, size, value: changeOf(view, change), price: r.price, change, volume: r.volume, instrument: chartOf(r.symbol) });
  }
  return { tiles, unpriced: { count: 0, share: 0 }, hidden: 0 };
}

/** How the tiles stand together: how many rose and fell, and the change of the whole by size. */
export function breadth(tiles: readonly Pick<Tile, 'size' | 'value'>[]): { up: number; down: number; average: number | null } {
  let up = 0;
  let down = 0;
  let sum = 0;
  let total = 0;
  for (const { size, value } of tiles) {
    if (value === null) continue;
    if (value > 0) up += 1;
    else if (value < 0) down += 1;
    sum += size * value;
    total += size;
  }
  return { up, down, average: total > 0 ? sum / total : null };
}
