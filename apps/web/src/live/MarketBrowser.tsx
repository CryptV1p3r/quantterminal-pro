import type { LiveMarketInfo, LiveVenue } from '@quantterminal/sdk/live';
import { RotateCw, Star, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { cn } from '../ui/cn.ts';
import { onPhone } from '../ui/phone.ts';
import { ALL_GROUPS, filterMarkets, formatPct, formatPrice, formatUsd, groupsOf, MAIN_DEX, marketTitle } from './browse.ts';
import { VENUE_LABELS } from './markets.ts';
import { useMarketList } from './useMarketList.ts';

/** Rows rendered at once; the search narrows the rest. */
export const MARKET_ROWS_SHOWN = 300;

interface MarketBrowserProps {
  /** The tab it opens on. */
  venue: LiveVenue;
  /** `symbol@venue` of the active chart, highlighted in the list. */
  current: string | null;
  favorites: readonly string[];
  onToggleFavorite: (market: string) => void;
  /** Open `symbol` on `venue` in the active chart. */
  onPick: (venue: LiveVenue, symbol: string) => void;
  onClose: () => void;
}

const tab = (on: boolean) => cn('h-8 rounded-md px-2.5 font-medium', on ? 'bg-edge-strong text-ink' : 'text-ink-muted hover:text-ink');
const head = 'px-3 pb-1.5 pt-2 text-right font-normal';
const cell = 'px-3 py-2 text-right';

/**
 * Every market of a live venue: search by symbol or base asset (the index perps also by their
 * futures tickers and index names: ES, NQ, S&P 500, Nasdaq), filter Binance pairs by quote and
 * Hyperliquid perps by dex, sorted by 24 h dollar volume, with price, 24 h change and volume
 * (and funding, open interest and leverage for Hyperliquid perps). Picking a row opens it on
 * the active chart; the star adds it to the watchlist. Arrow keys and Enter work from the
 * search box, Escape closes.
 */
export function MarketBrowser({ venue: initialVenue, current, favorites, onToggleFavorite, onPick, onClose }: MarketBrowserProps) {
  const [venue, setVenue] = useState<LiveVenue>(initialVenue);
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState(ALL_GROUPS);
  const [highlight, setHighlight] = useState(0);
  const list = useMarketList(venue, true);
  const listRef = useRef<HTMLTableSectionElement>(null);

  const markets = list.markets ?? [];
  const groups = useMemo(() => groupsOf(markets), [markets]);
  const matches = useMemo(() => filterMarkets(markets, query, group), [markets, query, group]);
  const shown = matches.slice(0, MARKET_ROWS_SHOWN);
  const perps = venue === 'hyperliquid';

  useEffect(() => setHighlight(0), [query, group, venue]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${highlight}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  const pick = (m: LiveMarketInfo) => {
    onPick(m.venue, m.symbol);
    onClose();
  };
  const switchVenue = (v: LiveVenue) => {
    setVenue(v);
    setGroup(ALL_GROUPS);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-16 phone:pt-0" onPointerDown={onClose}>
      <div
        data-testid="market-browser"
        role="dialog"
        aria-label="Live markets"
        className="touch flex max-h-[80vh] w-[56rem] max-w-[95vw] flex-col overflow-hidden rounded-xl bg-panel text-[14px] shadow-2xl ring-1 ring-edge-strong phone:h-(--phone-height) phone:max-h-none phone:max-w-none phone:rounded-none phone:pt-[env(safe-area-inset-top)] phone:ring-0"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-1.5 px-3 pt-3 phone:flex-wrap">
          {(Object.keys(VENUE_LABELS) as LiveVenue[]).map((v) => (
            <button key={v} type="button" data-testid={`market-venue-${v}`} aria-pressed={v === venue} className={tab(v === venue)} onClick={() => switchVenue(v)}>
              {VENUE_LABELS[v]}
            </button>
          ))}
          <input
            data-testid="market-search"
            aria-label="Search markets"
            autoFocus={!onPhone()}
            placeholder={perps ? 'Search perps (BTC, kPEPE, ES, NQ, S&P 500, Nasdaq)' : 'Search pairs (BTC, PEPEUSDT, ETH/BTC)'}
            className="ml-1.5 h-8 min-w-0 flex-1 rounded-md bg-panel-raised px-2.5 phone:order-1 phone:ml-0 phone:basis-[55%] short:basis-[80%]"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlight((h) => Math.min(h + 1, shown.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlight((h) => Math.max(h - 1, 0));
              } else if (e.key === 'Enter') {
                const m = shown[highlight];
                if (m !== undefined) pick(m);
              }
            }}
          />
          <select
            data-testid={perps ? 'market-dex' : 'market-quote'}
            aria-label={perps ? 'Perp dex' : 'Quote asset'}
            title={perps ? 'Hyperliquid perp dex: the main dex lists the crypto perps; builder dexes (xyz, …) list stocks, indices and commodities' : undefined}
            className="h-8 rounded-md bg-panel-raised px-2 phone:order-1 phone:max-w-[42%]"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
          >
            <option value={ALL_GROUPS}>{perps ? 'All dexes' : 'All quotes'}</option>
            {groups.map((g) => (
              <option key={g.group} value={g.group}>
                {g.group === MAIN_DEX ? 'Main (crypto)' : g.group} ({g.count})
              </option>
            ))}
          </select>
          <button type="button" aria-label="Close" className="grid size-8 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink phone:ml-auto phone:size-10" onClick={onClose}>
            <X className="size-4 phone:size-5" />
          </button>
        </div>
        <div className="flex items-center gap-3 px-3 pb-1 pt-2 text-xs text-ink-muted">
          <span data-testid="market-count" data-total={markets.length} data-matches={matches.length}>
            {list.markets === null
              ? list.loading
                ? 'Loading every market…'
                : 'No market list yet'
              : `${markets.length.toLocaleString('en-US')} markets${matches.length !== markets.length ? `, ${matches.length.toLocaleString('en-US')} match` : ''}${matches.length > shown.length ? `, showing the top ${shown.length} by volume` : ''}`}
          </span>
          {list.fetchedMs !== null && <span>Updated {new Date(list.fetchedMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
          {list.unavailable.length > 0 && (
            <span data-testid="market-unavailable" className="text-warn" title={list.unavailable.map((u) => `${u.dex}: ${u.reason}`).join('\n')}>
              {list.unavailable.length === 1 ? 'Dex' : `${list.unavailable.length} dexes`} not loaded: {list.unavailable.map((u) => u.dex).join(', ')}
            </span>
          )}
          {list.error !== null && (
            <span data-testid="market-error" className="text-down" title={list.error}>
              {list.markets === null ? 'Could not load the list' : 'Could not refresh'}: {list.error}
            </span>
          )}
          <button type="button" data-testid="market-refresh" className="ml-auto flex h-6 items-center gap-1.5 rounded-md px-2 hover:bg-panel-hover hover:text-ink disabled:opacity-50" disabled={list.loading} onClick={list.refresh}>
            <RotateCw className="size-3" />
            {list.loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <table className="w-full border-collapse tabular-nums">
            <thead className="sticky top-0 z-10 bg-panel text-xs text-ink-muted">
              <tr>
                <th className="w-10" />
                <th className="pb-1.5 pl-2 pr-3 pt-2 text-left font-normal">{perps ? 'Perp' : 'Pair'}</th>
                <th className={head}>{perps ? 'Mark' : 'Last'}</th>
                <th className={head}>24h</th>
                <th className={cn(head, 'phone:hidden')}>24h volume</th>
                {perps && (
                  <>
                    <th className={cn(head, 'phone:hidden')}>Funding /h</th>
                    <th className={cn(head, 'phone:hidden')}>Open interest</th>
                    <th className={cn(head, 'phone:hidden')}>Max lev.</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody ref={listRef}>
              {shown.map((m, i) => {
                const key = `${m.symbol}@${m.venue}`;
                const starred = favorites.includes(key);
                const title = marketTitle(m);
                const change = m.changePct;
                return (
                  <tr
                    key={key}
                    data-testid="market-row"
                    data-symbol={m.symbol}
                    data-index={i}
                    aria-selected={i === highlight}
                    className={cn('group cursor-pointer', i === highlight ? 'bg-panel-hover' : key === current && 'bg-panel-raised')}
                    onPointerEnter={() => setHighlight(i)}
                    onClick={() => pick(m)}
                  >
                    <td className="pl-3 text-center phone:pl-1">
                      <button
                        type="button"
                        data-testid="market-star"
                        aria-pressed={starred}
                        title={starred ? 'Remove from watchlist' : 'Add to watchlist'}
                        className={cn('grid size-6 place-items-center rounded hover:text-ink phone:size-11', starred ? 'text-ink' : 'text-ink-faint opacity-0 focus-visible:opacity-100 group-hover:opacity-100 phone:opacity-100')}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleFavorite(key);
                        }}
                      >
                        <Star className="size-3.5 phone:size-5" fill={starred ? 'currentColor' : 'none'} />
                      </button>
                    </td>
                    <td className="py-1.5 pl-2 pr-3">
                      <span className="flex items-center gap-2.5 phone:flex-wrap phone:gap-y-0">
                        <PairMark instrument={key} size={24} />
                        <span className="font-medium phone:text-[15px]">{m.symbol}</span>
                        {perps && m.quote !== 'USDC' && <span className="text-xs text-ink-muted">Settles in {m.quote}</span>}
                        {title !== null && (
                          <span data-testid="market-title" title={title.note} className="truncate text-xs text-ink-muted">
                            {title.title}
                          </span>
                        )}
                        <span className="hidden basis-full pl-[34px] text-[13px] text-ink-muted phone:block">Volume {formatUsd(m.volumeUsd)}</span>
                      </span>
                    </td>
                    <td className={cell}>{formatPrice(m.price)}</td>
                    <td className={cn(cell, change === null || change === 0 ? 'text-ink-muted' : change > 0 ? 'text-up' : 'text-down')}>{formatPct(change)}</td>
                    <td className={cn(cell, 'phone:hidden')}>{formatUsd(m.volumeUsd)}</td>
                    {perps && (
                      <>
                        <td className={cn(cell, 'text-ink-muted phone:hidden')}>{m.funding === null ? '—' : formatPct(m.funding * 100, 4)}</td>
                        <td className={cn(cell, 'phone:hidden')}>{formatUsd(m.openInterestUsd)}</td>
                        <td className={cn(cell, 'text-ink-muted phone:hidden')}>{m.maxLeverage === null ? '—' : `${m.maxLeverage}×`}</td>
                      </>
                    )}
                  </tr>
                );
              })}
              {list.markets !== null && shown.length === 0 && (
                <tr>
                  <td colSpan={perps ? 8 : 5} className="px-3 py-3 text-ink-muted">
                    No market matches. Symbols the venue lists but this list lacks can still be typed in the symbol box.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
