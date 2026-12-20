import type { IndicatorSpec } from '@quantterminal/quant-wasm';
import { Check, Search, Star } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { groupByCategory } from '../indicators/series.ts';
import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent } from '../ui/primitives.tsx';

const FAVORITES_KEY = 'qt.indicators.favorites';

function loadFavorites(): string[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(FAVORITES_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const CATEGORY_LABELS: Record<string, string> = {
  overlap: 'Moving averages and bands',
  momentum: 'Momentum',
  volume: 'Volume',
  volatility: 'Volatility',
  trend: 'Trend',
  price: 'Price transforms',
  statistic: 'Statistics',
  cycle: 'Cycles',
  pattern: 'Candlestick patterns',
};
const labelOf = (category: string) => CATEGORY_LABELS[category] ?? category.charAt(0).toUpperCase() + category.slice(1);

interface IndicatorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  catalog: readonly IndicatorSpec[];
  /** Indicator ids on the active chart. */
  onChart: readonly string[];
  onAdd: (id: string) => void;
  onClear: () => void;
}

/**
 * Indicators: search the Rust catalog by name or id, browse it by category, keep favourites
 * (stored in this browser), and add any number to the active chart; the dialog stays open so
 * several can be added in a row.
 */
export function IndicatorDialog({ open, onOpenChange, catalog, onChart, onAdd, onClear }: IndicatorDialogProps) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('all');
  const [favorites, setFavorites] = useState<string[]>(loadFavorites);
  useEffect(() => {
    try {
      window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
    } catch {
      // Storage unavailable: favourites last for this page.
    }
  }, [favorites]);
  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  const groups = useMemo(() => groupByCategory(catalog), [catalog]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const pool = category === 'favorites' ? catalog.filter((s) => favorites.includes(s.id)) : category === 'all' ? catalog : catalog.filter((s) => s.category === category);
    if (q === '') return pool;
    const exact = pool.filter((s) => s.id === q || s.name.toLowerCase() === q);
    const prefix = pool.filter((s) => !exact.includes(s) && (s.id.startsWith(q) || s.name.toLowerCase().startsWith(q)));
    const rest = pool.filter((s) => !exact.includes(s) && !prefix.includes(s) && (s.name.toLowerCase().includes(q) || s.id.includes(q)));
    return [...exact, ...prefix, ...rest];
  }, [catalog, category, favorites, query]);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const id of onChart) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [onChart]);

  const tab = (id: string, label: string, count: number) => (
    <button
      key={id}
      type="button"
      data-testid={`indicator-category-${id}`}
      aria-pressed={category === id}
      className="flex min-h-8 w-full items-center gap-3 rounded px-2.5 py-1.5 text-left text-[13px] leading-snug text-ink-muted hover:bg-panel-hover hover:text-ink aria-pressed:bg-panel-hover aria-pressed:text-ink"
      onClick={() => setCategory(id)}
    >
      <span className="min-w-0 flex-1">{label}</span>
      <span className="tnum min-w-6 shrink-0 rounded bg-panel-edge/70 px-1.5 text-center text-[11px] leading-[18px] text-ink-faint">{count}</span>
    </button>
  );
  const section = (label: string) => <p className="px-2.5 pt-3 pb-1 text-[10.5px] font-medium tracking-[0.08em] text-ink-faint uppercase first:pt-1">{label}</p>;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Indicators" data-testid="indicator-dialog" className="h-[min(620px,76vh)] w-[min(780px,calc(100vw-2rem))]">
        <div className="flex items-center gap-2 border-b border-panel-edge px-4">
          <Search className="size-4 text-ink-muted" />
          <input
            data-testid="indicator-search"
            aria-label="Search indicators"
            // The dialog opens to search.
            autoFocus
            placeholder={`Search ${catalog.length} indicators`}
            className="h-11 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-faint"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              const first = shown[0];
              if (e.key === 'Enter' && first !== undefined) onAdd(first.id);
            }}
          />
        </div>
        <div className="flex min-h-0 flex-1">
          <nav aria-label="Categories" className="w-[224px] shrink-0 overflow-y-auto border-r border-panel-edge p-2">
            {section('Personal')}
            {tab('favorites', 'Favorites', favorites.length)}
            {section('Built-in')}
            {tab('all', 'All indicators', catalog.length)}
            {groups.map(([c, specs]) => tab(c, labelOf(c), specs.length))}
          </nav>
          <div role="list" aria-label="Indicators" className="min-w-0 flex-1 overflow-y-auto py-1">
            {shown.length === 0 && (
              <p className="px-4 py-6 text-center text-[13px] text-ink-muted">
                {category === 'favorites' ? 'Star an indicator to keep it here.' : 'No indicator matches.'}
              </p>
            )}
            {shown.map((spec) => {
              const fav = favorites.includes(spec.id);
              const n = counts.get(spec.id) ?? 0;
              return (
                <div
                  key={spec.id}
                  role="listitem"
                  data-testid="indicator-option"
                  data-indicator={spec.id}
                  className="group flex h-9 cursor-pointer items-center gap-2 px-3 hover:bg-panel-hover"
                  onClick={() => onAdd(spec.id)}
                >
                  <button
                    type="button"
                    data-testid="indicator-favorite"
                    aria-pressed={fav}
                    aria-label={fav ? `Remove ${spec.name} from favorites` : `Add ${spec.name} to favorites`}
                    className={cn('grid size-6 place-items-center rounded hover:bg-panel-raised', fav ? 'text-warn' : 'text-ink-faint opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
                    onClick={(e) => {
                      e.stopPropagation();
                      setFavorites((f) => (fav ? f.filter((x) => x !== spec.id) : [...f, spec.id]));
                    }}
                  >
                    <Star className={cn('size-3.5', fav && 'fill-warn')} strokeWidth={1.75} />
                  </button>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{spec.name}</span>
                  <span className="text-[11px] text-ink-faint">{spec.overlay ? 'On price' : 'Own pane'}</span>
                  <span className="w-16 text-right text-[11px] text-ink-faint">{spec.reference === 'talib' ? 'TA-Lib' : 'Formula'}</span>
                  <span className="flex w-8 justify-end">{n > 0 && <span className="flex items-center gap-0.5 text-[11px] text-accent"><Check className="size-3.5" />{n > 1 ? n : ''}</span>}</span>
                </div>
              );
            })}
          </div>
        </div>
        <div className="flex h-11 shrink-0 items-center gap-2 border-t border-panel-edge px-4 text-[12px] text-ink-muted">
          <span data-testid="indicators-on-chart">{onChart.length === 0 ? 'No indicators on this chart' : `${onChart.length} on this chart`}</span>
          <div className="flex-1" />
          <button
            type="button"
            data-testid="indicators-clear"
            disabled={onChart.length === 0}
            className="h-7 rounded px-2.5 text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-40"
            onClick={onClear}
          >
            Remove all
          </button>
          <button type="button" className="h-7 rounded bg-panel-hover px-3 text-ink hover:bg-edge-strong" onClick={() => onOpenChange(false)}>
            Done
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
