import type { LiveMarketInfo, LiveVenue } from '@quantterminal/sdk/live';
import { useEffect, useMemo, useRef, useState } from 'react';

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

const tab = (on: boolean) => `rounded px-2 py-0.5 ${on ? 'bg-accent/20 text-accent' : 'text-ink-muted hover:text-ink'}`;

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
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-16" onPointerDown={onClose}>
      <div
        data-testid="market-browser"
        role="dialog"
        aria-label="Live markets"
        className="flex max-h-[80vh] w-[56rem] max-w-[95vw] flex-col overflow-hidden rounded-lg border border-panel-edge bg-panel-raised text-sm shadow-2xl"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-panel-edge px-3 py-2">
          {(Object.keys(VENUE_LABELS) as LiveVenue[]).map((v) => (
            <button key={v} type="button" data-testid={`market-venue-${v}`} aria-pressed={v === venue} className={tab(v === venue)} onClick={() => switchVenue(v)}>
              {VENUE_LABELS[v]}
            </button>
          ))}
          <input
            data-testid="market-search"
            aria-label="Search markets"
            autoFocus
            placeholder={perps ? 'Search perps (BTC, kPEPE, ES, NQ, S&P 500, Nasdaq)' : 'Search pairs (BTC, PEPEUSDT, ETH/BTC)'}
            className="min-w-0 flex-1 rounded border border-panel-edge bg-panel px-2 py-1 outline-none focus:border-accent"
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
            className="rounded border border-panel-edge bg-panel px-1.5 py-1"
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
          <button type="button" aria-label="Close" className="px-1 text-ink-muted hover:text-ink" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="flex items-center gap-2 border-b border-panel-edge px-3 py-1 text-xs text-ink-muted">
          <span data-testid="market-count" data-total={markets.length} data-matches={matches.length}>
            {list.markets === null
              ? list.loading
                ? 'Loading every market…'
                : 'No market list yet'
              : `${markets.length.toLocaleString('en-US')} markets${matches.length !== markets.length ? ` · ${matches.length.toLocaleString('en-US')} match` : ''}${matches.length > shown.length ? ` · showing the top ${shown.length} by volume` : ''}`}
          </span>
          {list.fetchedMs !== null && <span>· updated {new Date(list.fetchedMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
          {list.unavailable.length > 0 && (
            <span data-testid="market-unavailable" className="text-amber-400" title={list.unavailable.map((u) => `${u.dex}: ${u.reason}`).join('\n')}>
              · {list.unavailable.length === 1 ? 'dex' : `${list.unavailable.length} dexes`} not loaded: {list.unavailable.map((u) => u.dex).join(', ')}
            </span>
          )}
          {list.error !== null && (
            <span data-testid="market-error" className="text-down" title={list.error}>
              · {list.markets === null ? 'could not load the list' : 'could not refresh'}: {list.error}
            </span>
          )}
          <button type="button" data-testid="market-refresh" className="ml-auto rounded border border-panel-edge px-1.5 hover:bg-panel-edge disabled:opacity-50" disabled={list.loading} onClick={list.refresh}>
            {list.loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <table className="w-full border-collapse tabular-nums">
            <thead className="sticky top-0 bg-panel-raised text-xs text-ink-muted">
              <tr>
                <th className="w-6" />
                <th className="px-2 py-1 text-left font-normal">{perps ? 'Perp' : 'Pair'}</th>
                <th className="px-2 py-1 text-right font-normal">{perps ? 'Mark' : 'Last'}</th>
                <th className="px-2 py-1 text-right font-normal">24h</th>
                <th className="px-2 py-1 text-right font-normal">24h volume</th>
                {perps && (
                  <>
                    <th className="px-2 py-1 text-right font-normal">Funding /h</th>
                    <th className="px-2 py-1 text-right font-normal">Open interest</th>
                    <th className="px-2 py-1 text-right font-normal">Max lev.</th>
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
                    className={`cursor-pointer ${i === highlight ? 'bg-panel-edge' : 'hover:bg-panel-edge/60'} ${key === current ? 'text-accent' : ''}`}
                    onPointerEnter={() => setHighlight(i)}
                    onClick={() => pick(m)}
                  >
                    <td className="px-1 text-center">
                      <button
                        type="button"
                        data-testid="market-star"
                        aria-pressed={starred}
                        title={starred ? 'Remove from watchlist' : 'Add to watchlist'}
                        className={starred ? 'text-amber-300' : 'text-ink-muted hover:text-ink'}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleFavorite(key);
                        }}
                      >
                        {starred ? '★' : '☆'}
                      </button>
                    </td>
                    <td className="px-2 py-0.5">
                      <span className="font-mono">{m.symbol}</span>
                      {!perps && (
                        <span className="ml-2 text-xs text-ink-muted">
                          {m.base}/{m.quote}
                        </span>
                      )}
                      {perps && m.quote !== 'USDC' && <span className="ml-2 text-xs text-ink-muted">settles in {m.quote}</span>}
                      {title !== null && (
                        <span data-testid="market-title" title={title.note} className="ml-2 text-xs text-accent/80">
                          {title.title}
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-0.5 text-right font-mono">{formatPrice(m.price)}</td>
                    <td className={`px-2 py-0.5 text-right ${change === null || change === 0 ? 'text-ink-muted' : change > 0 ? 'text-up' : 'text-down'}`}>{formatPct(change)}</td>
                    <td className="px-2 py-0.5 text-right">{formatUsd(m.volumeUsd)}</td>
                    {perps && (
                      <>
                        <td className="px-2 py-0.5 text-right text-ink-muted">{m.funding === null ? '—' : formatPct(m.funding * 100, 4)}</td>
                        <td className="px-2 py-0.5 text-right">{formatUsd(m.openInterestUsd)}</td>
                        <td className="px-2 py-0.5 text-right text-ink-muted">{m.maxLeverage === null ? '—' : `${m.maxLeverage}×`}</td>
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
