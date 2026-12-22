import { ArrowDown, ArrowUp } from 'lucide-react';
import { useMemo, useState } from 'react';

import { formatUsd } from '../live/browse.ts';
import { formatQuote, toneOf } from '../shell/quotes.ts';
import { cn } from '../ui/cn.ts';
import type { MapView, Tile } from './model.ts';
import { formatFigure } from './paint.ts';
import { TileMark } from './TileMark.tsx';

type Column = { id: string; label: string; of: (t: Tile) => number | null; show: (t: Tile) => string; tone?: (t: Tile) => string };

const change = (window: '1h' | '24h' | '7d' | '30d' | '1y', label: string): Column => ({
  id: window,
  label,
  of: (t) => t.change[window] ?? null,
  show: (t) => formatFigure(t.change[window] ?? null),
  tone: (t) => toneOf(t.change[window] ?? null),
});

const COLUMNS: readonly Column[] = [
  { id: 'price', label: 'Price', of: (t) => t.price, show: (t) => formatQuote(t.price) },
  change('1h', '1h'),
  change('24h', '24h'),
  change('7d', '7 days'),
  change('30d', '30 days'),
  change('1y', '1 year'),
  { id: 'weight', label: 'Index share', of: (t) => t.weight, show: (t) => (t.weight === null ? '—' : `${(t.weight * 100).toFixed(2)}%`) },
  { id: 'cap', label: 'Market cap', of: (t) => t.cap, show: (t) => formatUsd(t.cap) },
  { id: 'volume', label: 'Volume 24h', of: (t) => t.volume, show: (t) => formatUsd(t.volume) },
  { id: 'interest', label: 'Open interest', of: (t) => t.interest, show: (t) => formatUsd(t.interest) },
  { id: 'funding', label: 'Funding a year', of: (t) => t.funding, show: (t) => formatFigure(t.funding), tone: (t) => toneOf(t.funding) },
];

const PAGE = 200;

/** The markets of a map as rows, sorted by a click on a column. */
export function HeatmapTable({ tiles, view, onOpen }: { tiles: readonly Tile[]; view: MapView; onOpen: (tile: Tile) => void }) {
  const columns = useMemo(() => COLUMNS.filter((c) => tiles.some((t) => c.of(t) !== null)), [tiles]);
  const grouped = view.group !== 'none' && tiles.some((t) => t.group !== '');
  const [sort, setSort] = useState<{ id: string; down: boolean }>({ id: 'size', down: true });
  const [shown, setShown] = useState(PAGE);
  const rows = useMemo(() => {
    const column = columns.find((c) => c.id === sort.id);
    const sign = sort.down ? -1 : 1;
    const by = (compare: (a: Tile, b: Tile) => number) => [...tiles].sort((a, b) => compare(a, b) * sign);
    if (sort.id === 'symbol') return by((a, b) => a.label.localeCompare(b.label));
    if (sort.id === 'group') return by((a, b) => a.group.localeCompare(b.group));
    if (column === undefined) return by((a, b) => a.size - b.size);
    // Rows without a figure come last whichever way it is sorted.
    return by((a, b) => {
      const [x, y] = [column.of(a), column.of(b)];
      return x === null ? (y === null ? 0 : sign) : y === null ? -sign : x - y;
    });
  }, [tiles, columns, sort]);
  const header = (id: string, label: string, left = false) => (
    <th key={id} scope="col" aria-sort={sort.id === id ? (sort.down ? 'descending' : 'ascending') : 'none'} className={cn('sticky top-0 z-10 bg-canvas px-3 py-2.5 font-normal whitespace-nowrap text-ink-muted', left ? 'text-left' : 'text-right')}>
      <button type="button" className="inline-flex items-center gap-1 hover:text-ink" onClick={() => setSort((s) => ({ id, down: s.id === id ? !s.down : !left }))}>
        {label}
        {sort.id === id && (sort.down ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />)}
      </button>
    </th>
  );
  return (
    <div data-testid="heatmap-table" className="size-full overflow-auto">
      <table className="w-full border-separate border-spacing-0 text-[13.5px]">
        <thead>
          <tr>
            {header('symbol', 'Symbol', true)}
            {columns.map((c) => header(c.id, c.label))}
            {grouped && header('group', 'Group', true)}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, shown).map((t) => (
            <tr
              key={t.id}
              data-testid="heatmap-row"
              data-symbol={t.id}
              data-group={t.group}
              data-change={t.value ?? ''}
              data-chartable={t.instrument !== null}
              className={cn('group', t.instrument !== null && 'cursor-pointer hover:bg-panel-raised')}
              onClick={() => t.instrument !== null && onOpen(t)}
            >
              <td className="border-t border-panel-edge px-3 py-1.5">
                <button type="button" disabled={t.instrument === null} className="flex max-w-[320px] items-center gap-2.5 text-left">
                  <TileMark tile={t} size={26} />
                  <span className="font-medium text-ink">{t.label}</span>
                  <span className="truncate text-ink-muted">{t.name}</span>
                </button>
              </td>
              {columns.map((c) => (
                <td key={c.id} className={cn('border-t border-panel-edge px-3 text-right whitespace-nowrap', c.tone?.(t) ?? 'text-ink')}>
                  {c.show(t)}
                </td>
              ))}
              {grouped && <td className="border-t border-panel-edge px-3 whitespace-nowrap text-ink-muted">{t.group}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown && (
        <button type="button" className="mx-auto my-4 block h-9 rounded-lg bg-panel-raised px-4 text-[13px] hover:bg-panel-hover" onClick={() => setShown((n) => n + PAGE)}>
          Show {Math.min(PAGE, rows.length - shown)} more
        </button>
      )}
    </div>
  );
}
