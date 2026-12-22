import { ArrowDownUp, LayoutList, Plus, X } from 'lucide-react';
import { useContext, useMemo, useState } from 'react';

import { marketTitle } from '../live/browse.ts';
import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuTrigger, Tip } from '../ui/primitives.tsx';
import { QuoteContext, type QuoteSource, formatChange, formatChangePct, formatQuote, quoteOf, toneOf, useQuote } from './quotes.ts';

export type WatchSort = 'manual' | 'symbol' | 'change' | 'price';
const SORT_LABELS: Record<WatchSort, string> = { manual: 'As added', symbol: 'Symbol', change: 'Change %', price: 'Last price' };

const ASSET_LABELS: Record<string, string> = { CRYPTO: 'Crypto', EQUITY: 'Stock', FX: 'Forex', FUTURES: 'Futures', OPTIONS: 'Options' };

/** A one-line description of an instrument from the market list or its bars. */
export function useDescription(instrument: string): string {
  return describe(useContext(QuoteContext), instrument);
}

/** {@link useDescription} outside a component. */
export function describe(source: QuoteSource, instrument: string): string {
  const market = source.marketOf(instrument);
  const [symbol = '', venue = ''] = instrument.split('@');
  if (market !== null) {
    const alias = marketTitle(market);
    if (alias !== null) return alias.title;
    return market.venue === 'hyperliquid' ? `${market.base} perpetual${market.dex === null ? '' : `, ${market.dex} dex`}` : `${market.base} / ${market.quote}`;
  }
  const assetClass = source.summaryOf(instrument)?.assetClass;
  if (assetClass !== undefined) return `${ASSET_LABELS[assetClass] ?? assetClass}, ${venue}`;
  if (venue === 'hyperliquid') return `${symbol} perpetual`;
  return venue;
}

/** A small round mark with the instrument's first letter, its hue fixed by the symbol. */
export function SymbolMark({ symbol, size = 'size-5' }: { symbol: string; size?: string }) {
  let hash = 0;
  for (const ch of symbol) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const base = symbol.replace(/^[a-z]+:/, '').replace(/^k(?=[A-Z])/, '');
  return (
    <span
      aria-hidden="true"
      className={cn('grid shrink-0 place-items-center rounded-full text-[10px] font-semibold text-[#0f0f0f]', size)}
      style={{ backgroundColor: `hsl(${hash % 360} 38% 62%)` }}
    >
      {base.charAt(0).toUpperCase()}
    </span>
  );
}

interface WatchlistProps {
  favorites: readonly string[];
  /** Instruments of the lake that are not in the watchlist. */
  lake: readonly string[];
  active: string | null;
  onPick: (instrument: string) => void;
  onAdd: () => void;
  onRemove: (instrument: string) => void;
  onBrowse: () => void;
  canAdd: boolean;
}

/** Watched markets and the series in the lake, with last price and 24 h change; a click charts one. */
export function Watchlist({ favorites, lake, active, onPick, onAdd, onRemove, onBrowse, canAdd }: WatchlistProps) {
  const [sort, setSort] = useState<WatchSort>('manual');
  const source = useContext(QuoteContext);
  const sorted = (list: readonly string[]) => {
    if (sort === 'manual') return list;
    const keyed = list.map((i) => ({ i, q: quoteOf(source, i) }));
    keyed.sort((a, b) =>
      sort === 'symbol' ? a.i.localeCompare(b.i) : sort === 'change' ? (b.q.changePct ?? -Infinity) - (a.q.changePct ?? -Infinity) : (b.q.price ?? -Infinity) - (a.q.price ?? -Infinity),
    );
    return keyed.map((k) => k.i);
  };
  const watched = useMemo(() => sorted(favorites), [favorites, sort, source]);
  const loaded = useMemo(() => sorted(lake), [lake, sort, source]);
  return (
    <section data-testid="watchlist" aria-label="Watchlist" className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-0.5 px-3">
        <h2 className="text-[13px] font-semibold text-ink">Watchlist</h2>
        <div className="flex-1" />
        <Tip label="Add this chart's symbol">
          <button type="button" data-testid="watchlist-add" aria-label="Add this chart's symbol" disabled={!canAdd} className="grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-35" onClick={onAdd}>
            <Plus className="size-4" strokeWidth={1.75} />
          </button>
        </Tip>
        <Tip label="Browse every market">
          <button type="button" data-testid="live-markets" aria-label="Browse every market" className="grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={onBrowse}>
            <LayoutList className="size-4" strokeWidth={1.75} />
          </button>
        </Tip>
        <Menu modal={false}>
          <Tip label={`Sort: ${SORT_LABELS[sort]}`}>
            <MenuTrigger asChild>
              <button type="button" data-testid="watchlist-sort" aria-label="Sort" className="grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink data-[state=open]:bg-panel-hover">
                <ArrowDownUp className="size-4" strokeWidth={1.75} />
              </button>
            </MenuTrigger>
          </Tip>
          <MenuContent align="end">
            <MenuLabel>Sort by</MenuLabel>
            <MenuRadioGroup value={sort} onValueChange={(v) => setSort(v as WatchSort)}>
              {(Object.keys(SORT_LABELS) as WatchSort[]).map((s) => (
                <MenuRadioItem key={s} value={s}>
                  {SORT_LABELS[s]}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuContent>
        </Menu>
      </header>
      <div className="flex shrink-0 items-center justify-between border-y border-panel-edge px-3 py-1 text-[11px] text-ink-faint">
        <span>Symbol</span>
        <span>Last</span>
      </div>
      <div role="list" className="min-h-0 flex-1 overflow-y-auto pb-2">
        {watched.length === 0 && <p className="px-3 py-3 text-[12px] text-ink-muted">Star a market, or use + to add the chart's symbol.</p>}
        {watched.map((i) => (
          <Row key={i} instrument={i} active={i === active} onPick={onPick} onRemove={onRemove} />
        ))}
        {loaded.length > 0 && <div className="mt-2 px-3 pt-2 pb-1 text-[11px] font-medium text-ink-faint">In the lake</div>}
        {loaded.map((i) => (
          <Row key={i} instrument={i} active={i === active} onPick={onPick} />
        ))}
      </div>
    </section>
  );
}

function Row({ instrument, active, onPick, onRemove }: { instrument: string; active: boolean; onPick: (i: string) => void; onRemove?: (i: string) => void }) {
  const quote = useQuote(instrument);
  const description = useDescription(instrument);
  const [symbol = ''] = instrument.split('@');
  return (
    <div
      role="listitem"
      data-testid="watchlist-row"
      data-instrument={instrument}
      aria-current={active}
      tabIndex={0}
      className={cn(
        'group relative flex h-10 cursor-pointer items-center gap-2.5 px-3 outline-none hover:bg-panel-hover focus-visible:bg-panel-hover',
        active && 'bg-accent/8 shadow-[inset_2px_0_0_var(--color-accent)]',
      )}
      onClick={() => onPick(instrument)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onPick(instrument);
      }}
    >
      <SymbolMark symbol={symbol} />
      <div className="min-w-0 flex-1 leading-tight">
        <div className="truncate text-[12.5px] font-semibold text-ink">{symbol}</div>
        <div className="truncate text-[11px] text-ink-faint">{description}</div>
      </div>
      <div className={cn('tnum text-right leading-tight', onRemove !== undefined && 'group-hover:opacity-0')}>
        <div className="text-[12.5px] text-ink">{formatQuote(quote.price)}</div>
        <div className={cn('text-[11px]', toneOf(quote.changePct))}>
          {quote.change === null ? '' : `${formatChange(quote.change, quote.price)} `}
          {formatChangePct(quote.changePct)}
        </div>
      </div>
      {onRemove !== undefined && (
        <button
          type="button"
          data-testid="watchlist-remove"
          aria-label={`Remove ${symbol} from the watchlist`}
          className="absolute right-3 hidden size-6 place-items-center rounded text-ink-muted group-hover:grid hover:bg-panel-raised hover:text-ink"
          onClick={(e) => {
            e.stopPropagation();
            onRemove(instrument);
          }}
        >
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}
