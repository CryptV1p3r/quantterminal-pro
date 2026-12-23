import { ChevronDown, LayoutList, Plus, X } from 'lucide-react';
import { useContext, useMemo, useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { useCompany } from '../heatmap/companies.ts';
import { venueLabel } from '../live/markets.ts';
import { marketTitle } from '../live/browse.ts';
import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuTrigger, Tip } from '../ui/primitives.tsx';
import { PriceText } from './PriceText.tsx';
import { QuoteContext, type QuoteSource, formatChange, formatChangePct, quoteOf, toneOf, useQuote } from './quotes.ts';

export type WatchSort = 'manual' | 'symbol' | 'change' | 'price';
const SORT_LABELS: Record<WatchSort, string> = { manual: 'As added', symbol: 'Symbol', change: 'Change %', price: 'Last price' };

const ASSET_LABELS: Record<string, string> = { CRYPTO: 'Crypto', EQUITY: 'Stock', FX: 'Forex', FUTURES: 'Futures', OPTIONS: 'Options' };

/** A one-line description of an instrument from the market list or its bars. */
export function useDescription(instrument: string): string {
  const source = useContext(QuoteContext);
  const assetClass = source.summaryOf(instrument)?.assetClass;
  const [symbol = '', venue = ''] = instrument.split('@');
  const company = useCompany(assetClass === 'EQUITY' ? symbol : null);
  return company === null ? describe(source, instrument) : `${company.name}, ${venueLabel(venue)}`;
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
  if (assetClass !== undefined) return `${ASSET_LABELS[assetClass] ?? assetClass}, ${venueLabel(venue)}`;
  if (venue === 'hyperliquid') return `${symbol} perpetual`;
  return venueLabel(venue);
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
  /** On a phone, where nothing hovers, this shows what takes a row away. */
  const [editing, setEditing] = useState(false);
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
      <header className="flex h-[50px] shrink-0 items-center gap-1 pr-2.5 pl-4">
        <h2 className="text-[17px] font-semibold text-ink phone:text-[24px]">Watchlist</h2>
        <div className="flex-1" />
        {favorites.length > 0 && (
          <button type="button" data-testid="watchlist-edit" aria-pressed={editing} className="hidden rounded-lg px-3 text-[15px] text-ink-muted active:bg-panel-hover aria-pressed:text-ink phone:block" onClick={() => setEditing(!editing)}>
            {editing ? 'Done' : 'Edit'}
          </button>
        )}
        <Tip label="Add this chart's symbol">
          <button type="button" data-testid="watchlist-add" aria-label="Add this chart's symbol" disabled={!canAdd} className="grid size-8 phone:size-11 place-items-center rounded-lg text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-35" onClick={onAdd}>
            <Plus className="size-[21px]" strokeWidth={1.5} />
          </button>
        </Tip>
        <Tip label="Browse every market">
          <button type="button" data-testid="live-markets" aria-label="Browse every market" className="grid size-8 phone:size-11 place-items-center rounded-lg text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={onBrowse}>
            <LayoutList className="size-[19px]" strokeWidth={1.5} />
          </button>
        </Tip>
      </header>
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-panel-edge px-4 text-[14px] text-ink-muted">
        <span>Symbol</span>
        <Menu modal={false}>
          <MenuTrigger asChild>
            <button type="button" data-testid="watchlist-sort" aria-label={`Sort: ${SORT_LABELS[sort]}`} className="-mr-1.5 flex h-7 items-center gap-1 rounded-md px-1.5 hover:bg-panel-hover hover:text-ink data-[state=open]:bg-panel-hover">
              {sort === 'manual' ? 'Sort by' : SORT_LABELS[sort]}
              <ChevronDown className="size-3.5" />
            </button>
          </MenuTrigger>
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
      </div>
      <div role="list" className="min-h-0 flex-1 overflow-y-auto">
        {watched.length === 0 && <p className="px-4 py-3 text-[14px] text-ink-muted">Star a market, or use + to add the chart's symbol.</p>}
        {watched.map((i) => (
          <Row key={i} instrument={i} active={i === active} onPick={onPick} onRemove={onRemove} editing={editing} />
        ))}
        {loaded.length > 0 && <div className="border-b border-panel-edge px-4 pt-4 pb-1.5 text-[13px] text-ink-faint">Saved bars</div>}
        {loaded.map((i) => (
          <Row key={i} instrument={i} active={i === active} onPick={onPick} />
        ))}
      </div>
    </section>
  );
}

function Row({ instrument, active, onPick, onRemove, editing = false }: { instrument: string; active: boolean; onPick: (i: string) => void; onRemove?: (i: string) => void; editing?: boolean }) {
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
        'group relative flex h-[53px] phone:h-[62px] cursor-pointer items-center gap-2.5 border-b border-panel-edge pr-4 pl-3.5 outline-none hover:bg-panel-raised focus-visible:bg-panel-raised',
        active && 'bg-panel-hover hover:bg-panel-hover phone:bg-canvas',
      )}
      onClick={() => onPick(instrument)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onPick(instrument);
      }}
    >
      <PairMark instrument={instrument} size={30} />
      <div className="min-w-0 flex-1 leading-[21px]">
        <div className="truncate text-[15.5px] font-medium text-ink">{symbol}</div>
        <div className="truncate text-[14px] text-ink-muted">{description}</div>
      </div>
      <div className={cn('text-right leading-[21px] whitespace-nowrap', onRemove !== undefined && 'group-hover:opacity-0', editing && 'opacity-0')}>
        <PriceText price={quote.price} of={instrument} className="block text-[15.5px] font-medium text-ink" />
        <div className={cn('tnum text-[14px]', toneOf(quote.changePct))}>
          {formatChange(quote.change, quote.price)} <span className="ml-1.5">{formatChangePct(quote.changePct)}</span>
        </div>
      </div>
      {onRemove !== undefined && (
        <button
          type="button"
          data-testid="watchlist-remove"
          aria-label={`Remove ${symbol} from the watchlist`}
          className={cn('absolute right-3 hidden size-8 place-items-center rounded-lg text-ink-muted group-hover:grid hover:bg-edge-strong hover:text-ink phone:size-11', editing && 'grid text-ink')}
          onClick={(e) => {
            e.stopPropagation();
            onRemove(instrument);
          }}
        >
          <X className="size-[18px]" strokeWidth={1.6} />
        </button>
      )}
    </div>
  );
}
