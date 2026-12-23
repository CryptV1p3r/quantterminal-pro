import type { LiveMarketInfo, LiveVenue } from '@quantterminal/sdk/live';
import { LayoutList, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { filterMarkets, formatPct, formatPrice, marketTitle } from '../live/browse.ts';
import { VENUE_LABELS, venueLabel } from '../live/markets.ts';
import { useMarketList } from '../live/useMarketList.ts';
import { cn } from '../ui/cn.ts';
import { onPhone, PHONE_CHIP, PHONE_PAGE } from '../ui/phone.ts';
import { Dialog, DialogContent, Tip } from '../ui/primitives.tsx';

type Source = 'all' | 'lake' | LiveVenue;
const SOURCES: readonly { id: Source; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'lake', label: 'Lake' },
  { id: 'binance', label: VENUE_LABELS.binance },
  { id: 'hyperliquid', label: VENUE_LABELS.hyperliquid },
];
/** Rows per live venue: the search narrows the rest. */
const ROWS_PER_VENUE = 120;

interface Row {
  instrument: string;
  symbol: string;
  venue: string;
  description: string;
  live: boolean;
  market: LiveMarketInfo | null;
  /** Timeframes stored in the lake, for a lake series. */
  lake: readonly string[] | null;
}

interface SymbolSearchProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What the search starts with: the letter that opened it. */
  initial?: string;
  /** Instruments in the lake with their timeframes. */
  lake: readonly { instrument: string; timeframes: readonly string[] }[];
  current: string | null;
  /** `live`: the instrument is a live market (picking it switches Live on). */
  onPick: (instrument: string, live: boolean) => void;
  onBrowse: () => void;
}

/**
 * Symbol search over everything the workstation can chart: the lake's series and every market
 * of the live venues (Binance spot pairs, Hyperliquid perps on every perp dex), best matches
 * first. Arrow keys move, Enter charts the highlighted row.
 */
export function SymbolSearch({ open, onOpenChange, initial = '', lake, current, onPick, onBrowse }: SymbolSearchProps) {
  const [query, setQuery] = useState('');
  const [source, setSource] = useState<Source>('all');
  const [highlight, setHighlight] = useState(0);
  const binance = useMarketList('binance', open && (source === 'all' || source === 'binance'));
  const hyperliquid = useMarketList('hyperliquid', open && (source === 'all' || source === 'hyperliquid'));
  const listRef = useRef<HTMLDivElement>(null);
  const phone = onPhone();

  useEffect(() => {
    if (open) {
      setQuery(initial);
      setHighlight(0);
    }
  }, [open, initial]);
  useEffect(() => setHighlight(0), [query, source]);

  const rows = useMemo((): Row[] => {
    const q = query.trim().toUpperCase();
    const out: Row[] = [];
    const seen = new Set<string>();
    if (source === 'all' || source === 'lake') {
      // A lake series that is also a live market shows the market's quote beside its lake chip.
      const quotes = new Map<string, LiveMarketInfo>();
      for (const m of [...(binance.markets ?? []), ...(hyperliquid.markets ?? [])]) quotes.set(`${m.symbol}@${m.venue}`, m);
      for (const { instrument, timeframes } of lake) {
        const [symbol = '', venue = ''] = instrument.split('@');
        if (q !== '' && !instrument.toUpperCase().includes(q)) continue;
        const market = quotes.get(instrument) ?? null;
        const alias = market === null ? null : marketTitle(market);
        const description = market === null ? timeframes.join(', ') : (alias?.title ?? (market.venue === 'hyperliquid' ? `${market.base} perpetual` : `${market.base} / ${market.quote}`));
        out.push({ instrument, symbol, venue, description, live: false, market, lake: timeframes });
        seen.add(instrument);
      }
    }
    for (const [venue, list] of [
      ['binance', binance.markets],
      ['hyperliquid', hyperliquid.markets],
    ] as const) {
      if (source !== 'all' && source !== venue) continue;
      const matches = filterMarkets(list ?? [], query).slice(0, source === 'all' ? ROWS_PER_VENUE : ROWS_PER_VENUE * 3);
      for (const m of matches) {
        const instrument = `${m.symbol}@${m.venue}`;
        if (seen.has(instrument)) continue;
        const alias = marketTitle(m);
        out.push({
          instrument,
          symbol: m.symbol,
          venue: m.venue,
          description: alias?.title ?? (m.venue === 'hyperliquid' ? `${m.base} perpetual` : `${m.base} / ${m.quote}`),
          live: true,
          market: m,
          lake: null,
        });
      }
    }
    return out;
  }, [query, source, lake, binance.markets, hyperliquid.markets]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${highlight}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  const pick = (row: Row) => {
    onPick(row.instrument, row.live);
    onOpenChange(false);
  };
  const loading = (binance.loading || hyperliquid.loading) && rows.length === 0;
  const error = rows.length === 0 ? (binance.error ?? hyperliquid.error) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Symbol search" className={cn('w-[min(720px,calc(100vw-2rem))]', PHONE_PAGE)} data-testid="symbol-search-dialog">
        <div className="flex items-center gap-2.5 px-4">
          <Search className="size-4 text-ink-muted" />
          <input
            data-testid="symbol-search-input"
            aria-label="Search symbols"
            // The dialog opens to type a symbol.
            autoFocus
            placeholder="Symbol, base asset, or ES, NQ, S&P 500"
            className="h-11 flex-1 bg-transparent text-[16px] text-ink outline-none! placeholder:text-ink-faint"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlight((h) => Math.min(rows.length - 1, h + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlight((h) => Math.max(0, h - 1));
              } else if (e.key === 'Enter') {
                const row = rows[highlight];
                if (row !== undefined) pick(row);
              }
            }}
          />
        </div>
        <div className="no-scrollbar flex shrink-0 items-center gap-1 px-3 pb-2 phone:gap-2 phone:overflow-x-auto phone:px-4">
          {SOURCES.map((s) => (
            <button
              key={s.id}
              type="button"
              data-testid={`symbol-source-${s.id}`}
              aria-pressed={source === s.id}
              className={cn('h-7 rounded-md px-2.5 text-[13px] text-ink-muted hover:bg-panel-hover hover:text-ink aria-pressed:bg-edge-strong aria-pressed:text-ink', PHONE_CHIP)}
              onClick={() => setSource(s.id)}
            >
              {s.label}
            </button>
          ))}
          <span data-testid="symbol-count" data-total={rows.length} className="ml-auto text-[12px] text-ink-faint phone:hidden">
            {rows.length.toLocaleString('en-US')} shown
          </span>
        </div>
        <div ref={listRef} role="listbox" aria-label="Symbols" className="max-h-[min(52vh,520px)] min-h-40 overflow-y-auto py-1 phone:max-h-none phone:flex-1 phone:overscroll-contain">
          {loading && <p className="px-4 py-6 text-center text-[14px] text-ink-muted">Loading market lists…</p>}
          {!loading && rows.length === 0 && (
            <p className="px-4 py-6 text-center text-[14px] text-ink-muted">{error !== null ? `No markets: ${error}` : 'Nothing matches. Try the base asset, such as BTC.'}</p>
          )}
          {rows.map((row, i) => (
            <div
              key={row.instrument}
              role="option"
              aria-selected={i === highlight}
              data-index={i}
              data-testid="symbol-option"
              data-instrument={row.instrument}
              className={cn('mx-1.5 flex h-11 cursor-pointer items-center gap-3 rounded-lg px-2.5 phone:h-15', i === highlight ? 'bg-panel-hover phone:bg-transparent' : 'hover:bg-panel-hover', row.instrument === current && 'bg-edge-strong/60')}
              onMouseMove={() => setHighlight(i)}
              onClick={() => pick(row)}
            >
              <PairMark instrument={row.instrument} size={phone ? 32 : 24} />
              {/* On a phone the name stands above the rest, which leaves room for the price. */}
              <span className="contents phone:flex phone:min-w-0 phone:flex-1 phone:flex-col phone:gap-0.5">
                <span className="w-32 shrink-0 truncate text-[14px] font-semibold text-ink phone:w-auto phone:text-[16px] phone:font-medium">{row.symbol}</span>
                <span className="flex min-w-0 flex-1 items-center gap-2 phone:flex-none">
                  {row.lake !== null && (
                    <Tip label={`In the lake: ${row.lake.join(', ')}`}>
                      <span data-testid="symbol-lake-chip" className="shrink-0 rounded bg-edge-strong px-1.5 py-0.5 text-[11.5px] leading-none text-ink-muted">
                        Saved
                      </span>
                    </Tip>
                  )}
                  <span className={cn('min-w-0 truncate text-[13px]', row.lake !== null && row.market === null ? 'tnum text-ink-faint' : 'text-ink-muted')}>
                    {!phone ? row.description : row.market === null ? venueLabel(row.venue) : `${row.description}, ${venueLabel(row.venue)}`}
                  </span>
                </span>
              </span>
              <span className="tnum flex w-40 shrink-0 items-baseline justify-end gap-2 text-[13px] phone:w-auto phone:flex-col phone:items-end phone:gap-0.5 phone:text-[15px]">
                {row.market === null ? (
                  <span className="text-ink-faint">—</span>
                ) : (
                  <>
                    <span className="text-ink">{formatPrice(row.market.price)}</span>
                    <span className={cn('w-14 text-right', row.market.changePct === null ? 'text-ink-faint' : row.market.changePct >= 0 ? 'text-up' : 'text-down')}>{formatPct(row.market.changePct)}</span>
                  </>
                )}
              </span>
              <span className="w-24 shrink-0 text-right text-[12px] text-ink-muted phone:hidden">{venueLabel(row.venue)}</span>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between border-t border-panel-edge px-4 py-2 text-[12px] text-ink-faint">
          <span className="phone:hidden">Enter charts the highlighted symbol; a live market turns Live on.</span>
          <button
            type="button"
            data-testid="symbol-browse"
            className="flex items-center gap-1.5 rounded px-2 py-1 text-[13px] text-ink-muted hover:bg-panel-hover hover:text-ink"
            onClick={() => {
              onOpenChange(false);
              onBrowse();
            }}
          >
            <LayoutList className="size-3.5" />
            Browse every market
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
