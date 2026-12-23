import type { IndicatorSpec } from '@quantterminal/quant-wasm';
import { Check, Plus, Search, SquareCode, Star } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { groupByCategory } from '../indicators/series.ts';
import { cn } from '../ui/cn.ts';
import { onPhone, PHONE_CHIP, PHONE_CHIP_ROW, PHONE_PAGE } from '../ui/phone.ts';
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

/** The indicators `q` (in lower case) names: exact names first, then beginnings, then any part. */
function ranked(pool: readonly IndicatorSpec[], q: string): IndicatorSpec[] {
  // A script's id is a number nobody knows.
  const idOf = (s: IndicatorSpec) => (s.category === 'script' ? '' : s.id);
  const exact = pool.filter((s) => idOf(s) === q || s.name.toLowerCase() === q);
  const prefix = pool.filter((s) => !exact.includes(s) && (idOf(s).startsWith(q) || s.name.toLowerCase().startsWith(q)));
  const rest = pool.filter((s) => !exact.includes(s) && !prefix.includes(s) && (s.name.toLowerCase().includes(q) || idOf(s).includes(q)));
  return [...exact, ...prefix, ...rest];
}

interface IndicatorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  catalog: readonly IndicatorSpec[];
  /** The user's own indicators, as the catalog lists its own. */
  scripts: readonly IndicatorSpec[];
  /** Indicator ids on the active chart. */
  onChart: readonly string[];
  onAdd: (id: string) => void;
  onClear: () => void;
  /** Opens the code of a script; `null` starts a new one. */
  onEdit: (id: string | null) => void;
}

/**
 * Indicators: search the Rust catalog and the user's scripts by name or id, browse them by category, keep favourites
 * (stored in this browser), and add any number to the active chart; the dialog stays open so
 * several can be added in a row.
 */
export function IndicatorDialog({ open, onOpenChange, catalog, scripts, onChart, onAdd, onClear, onEdit }: IndicatorDialogProps) {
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
    const every = [...scripts, ...catalog];
    const pool = category === 'favorites' ? every.filter((s) => favorites.includes(s.id)) : category === 'script' ? scripts : category === 'all' ? catalog : catalog.filter((s) => s.category === category);
    if (q === '') return pool;
    // Looking through everything finds the user's own as well.
    if (category === 'all') return ranked(every, q);
    return ranked(pool, q);
  }, [catalog, scripts, category, favorites, query]);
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
      className={cn('flex min-h-8 w-full items-center gap-3 rounded px-2.5 py-1.5 text-left text-[14px] leading-snug text-ink-muted hover:bg-panel-hover hover:text-ink aria-pressed:bg-panel-hover aria-pressed:text-ink', PHONE_CHIP)}
      onClick={() => setCategory(id)}
    >
      <span className="min-w-0 flex-1">{label}</span>
      <span className="tnum min-w-6 shrink-0 rounded bg-panel-edge/70 px-1.5 text-center text-[12px] leading-[18px] text-ink-faint phone:hidden">{count}</span>
    </button>
  );
  const section = (label: string) => <p className="px-2.5 pt-3 pb-1 text-[12.5px] text-ink-faint first:pt-1 phone:hidden">{label}</p>;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Indicators" data-testid="indicator-dialog" className={cn('h-[min(620px,76vh)] w-[min(780px,calc(100vw-2rem))]', PHONE_PAGE)}>
        <div className="flex items-center gap-2 border-b border-panel-edge px-4">
          <Search className="size-4 text-ink-muted" />
          <input
            data-testid="indicator-search"
            aria-label="Search indicators"
            // The dialog opens to search; on a phone the keyboard would cover half of the list.
            autoFocus={!onPhone()}
            placeholder={`Search ${catalog.length} indicators`}
            className="h-11 flex-1 bg-transparent text-[16px] text-ink outline-none! placeholder:text-ink-faint"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              const first = shown[0];
              if (e.key === 'Enter' && first !== undefined) onAdd(first.id);
            }}
          />
        </div>
        <div className="flex min-h-0 flex-1 phone:flex-col">
          <nav aria-label="Categories" className={cn('w-[224px] shrink-0 overflow-y-auto border-r border-panel-edge p-2 phone:flex phone:pt-3', PHONE_CHIP_ROW)}>
            {section('Personal')}
            {tab('favorites', 'Favorites', favorites.length)}
            {tab('script', 'My scripts', scripts.length)}
            {section('Built-in')}
            {tab('all', 'All indicators', catalog.length)}
            {groups.map(([c, specs]) => tab(c, labelOf(c), specs.length))}
          </nav>
          <div role="list" aria-label="Indicators" className="min-w-0 flex-1 overflow-y-auto py-1">
            {category === 'script' && (
              <button type="button" data-testid="indicator-new-script" className="flex h-9 w-full items-center gap-2 px-3 text-left text-[14px] text-ink phone:h-13 phone:text-[16px] hover:bg-panel-hover" onClick={() => onEdit(null)}>
                <span className="grid size-6 place-items-center text-ink-muted">
                  <Plus className="size-4" strokeWidth={1.75} />
                </span>
                Write a new script, or paste one
              </button>
            )}
            {shown.length === 0 && (category !== 'script' || query !== '') && (
              <p className="px-4 py-6 text-center text-[14px] text-ink-muted">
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
                  className="group flex h-9 cursor-pointer items-center gap-2 px-3 hover:bg-panel-hover phone:h-13 phone:active:bg-panel-hover"
                  onClick={() => onAdd(spec.id)}
                >
                  <button
                    type="button"
                    data-testid="indicator-favorite"
                    aria-pressed={fav}
                    aria-label={fav ? `Remove ${spec.name} from favorites` : `Add ${spec.name} to favorites`}
                    className={cn('grid size-6 place-items-center rounded hover:bg-panel-raised phone:size-11', fav ? 'text-warn' : 'text-ink-faint opacity-0 group-hover:opacity-100 focus-visible:opacity-100 phone:opacity-100')}
                    onClick={(e) => {
                      e.stopPropagation();
                      setFavorites((f) => (fav ? f.filter((x) => x !== spec.id) : [...f, spec.id]));
                    }}
                  >
                    <Star className={cn('size-3.5 phone:size-5', fav && 'fill-warn')} strokeWidth={1.75} />
                  </button>
                  <span className="min-w-0 flex-1 truncate text-[14px] text-ink phone:text-[16px]">{spec.name}</span>
                  <span className="text-[12px] text-ink-faint">{spec.overlay ? 'On price' : 'Own pane'}</span>
                  {spec.category === 'script' ? (
                    <button
                      type="button"
                      data-testid="indicator-edit-script"
                      aria-label={`Edit ${spec.name}`}
                      className="flex h-6 w-16 items-center justify-end gap-1 rounded text-[12px] text-ink-muted hover:text-ink"
                      onClick={(e) => {
                        e.stopPropagation();
                        onEdit(spec.id);
                      }}
                    >
                      <SquareCode className="size-3.5" strokeWidth={1.75} />
                      Edit
                    </button>
                  ) : (
                    <span className="w-16 text-right text-[12px] text-ink-faint phone:hidden">{spec.reference === 'talib' ? 'TA-Lib' : 'Formula'}</span>
                  )}
                  <span className="flex w-8 justify-end">{n > 0 && <span className="flex items-center gap-0.5 text-[12px] text-accent"><Check className="size-3.5" />{n > 1 ? n : ''}</span>}</span>
                </div>
              );
            })}
          </div>
        </div>
        <div className="flex h-11 shrink-0 items-center gap-2 border-t border-panel-edge px-4 text-[13px] text-ink-muted phone:h-15 phone:text-[14px]">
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
