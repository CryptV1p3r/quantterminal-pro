import { Pencil, Star, X } from 'lucide-react';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { cn } from '../ui/cn.ts';
import { Popover, PopoverContent, PopoverTrigger, Tip } from '../ui/primitives.tsx';
import { intervalGroups, intervalLabel, intervalName, isListed, matchesInterval, readInterval } from './intervalGroups.ts';
import { MAX_FAVORITES, type IntervalBook } from './intervals.ts';

export interface IntervalChoice {
  /** The interval of the active chart. */
  timeframe: string | null;
  /** Whether the chart has bars for an interval, or can get them. */
  available: (tf: string) => boolean;
  /** Whether a chart in an interval moves with the market now. */
  live: (tf: string) => boolean;
  /** Intervals the market is stored or streamed in, which may be ones the menu does not list. */
  offered: readonly string[];
  /** Starred and hand-made intervals. */
  book: IntervalBook;
  onPick: (tf: string) => void;
}

/** The interval button of the toolbar with its menu: every interval in a grid, a field to find or add one, stars for the toolbar. */
export function IntervalMenu({ choice, className, children }: { choice: IntervalChoice; className: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { timeframe } = choice;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label="Interval">
        <PopoverTrigger asChild>
          <button type="button" data-testid="timeframe-button" data-timeframe={timeframe ?? ''} aria-label="Interval" className={className} disabled={timeframe === null}>
            {children}
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        data-testid="interval-menu"
        aria-label="Chart interval"
        className="flex max-h-(--radix-popover-content-available-height) w-80 flex-col p-0"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          if (e.currentTarget instanceof HTMLElement) e.currentTarget.querySelector('input')?.focus();
        }}
      >
        <Choices choice={choice} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

function Choices({ choice: { timeframe, available, live, offered, book, onPick }, onClose }: { choice: IntervalChoice; onClose: () => void }) {
  const [text, setText] = useState('');
  const [editing, setEditing] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  const others = [...book.custom, ...offered, ...(timeframe === null ? [] : [timeframe])].filter((tf) => !isListed(tf));
  const groups = intervalGroups(available, others)
    .map((g) => ({ ...g, intervals: g.intervals.filter((i) => matchesInterval(i.tf, text)) }))
    .filter((g) => g.intervals.length > 0);
  const found = groups.flatMap((g) => g.intervals);
  const typed = readInterval(text);
  /** A length that has no button yet. */
  const fresh = typed !== null && !isListed(typed) && !others.includes(typed) ? typed : null;
  const full = book.favorites.length >= MAX_FAVORITES;

  const pick = (tf: string) => {
    onPick(tf);
    onClose();
  };
  const add = (tf: string) => {
    book.add(tf);
    pick(tf);
  };
  const enter = () => {
    if (typed !== null) {
      if (available(typed)) (fresh === null ? pick : add)(typed);
      return;
    }
    const only = found.filter((i) => i.available);
    if (text.trim() !== '' && only.length === 1 && only[0] !== undefined) pick(only[0].tf);
  };

  /** Arrow keys walk through the grid; up from its first row is the field. */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) || grid.current === null) return;
    const buttons = [...grid.current.querySelectorAll<HTMLButtonElement>('button[data-interval]:not(:disabled)')];
    const typing = e.target instanceof HTMLInputElement;
    if (typing) {
      if (e.key !== 'ArrowDown') return;
      e.preventDefault();
      (buttons.find((b) => b.dataset.interval === timeframe) ?? buttons[0])?.focus();
      return;
    }
    const at = buttons.findIndex((b) => b === document.activeElement);
    const here = buttons[at];
    if (here === undefined) return;
    e.preventDefault();
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      buttons[at + (e.key === 'ArrowRight' ? 1 : -1)]?.focus();
      return;
    }
    const box = here.getBoundingClientRect();
    const down = e.key === 'ArrowDown';
    const rows = buttons.map((b) => ({ b, r: b.getBoundingClientRect() })).filter(({ r }) => (down ? r.top > box.top + 1 : r.top < box.top - 1));
    const row = down ? Math.min(...rows.map(({ r }) => r.top)) : Math.max(...rows.map(({ r }) => r.top));
    const next = rows.filter(({ r }) => Math.abs(r.top - row) < 1).sort((x, y) => Math.abs(x.r.left - box.left) - Math.abs(y.r.left - box.left))[0];
    if (next !== undefined) next.b.focus();
    else if (!down) e.currentTarget.querySelector('input')?.focus();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <div className="flex h-12 shrink-0 items-center gap-2 pr-2.5 pl-4">
        <h2 className="flex-1 text-[15px] font-semibold">Chart interval</h2>
        <Tip label={editing ? 'Done' : 'Choose the intervals on the toolbar'}>
          <button
            type="button"
            data-testid="interval-edit"
            aria-label="Choose the intervals on the toolbar"
            aria-pressed={editing}
            className="grid size-8 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink aria-pressed:bg-ink aria-pressed:text-canvas"
            onClick={() => setEditing((on) => !on)}
          >
            <Pencil className="size-4" strokeWidth={1.7} />
          </button>
        </Tip>
      </div>
      <div className="shrink-0 px-3.5">
        <input
          data-testid="interval-search"
          aria-label="Search or add an interval"
          placeholder="Search or add: 5m, 2h, 1D"
          autoComplete="off"
          spellCheck={false}
          maxLength={12}
          className="tnum h-9 w-full rounded-lg border border-edge-strong bg-transparent px-3 text-[14px] outline-none! placeholder:text-ink-faint focus:border-ink-faint"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            enter();
          }}
        />
        {editing && (
          <p className="pt-2 text-[12.5px] leading-snug text-ink-muted">{full ? `The toolbar has room for ${MAX_FAVORITES}. Take one off to add another.` : 'Click an interval to put it on the toolbar or take it off.'}</p>
        )}
      </div>
      <div ref={grid} className="min-h-0 flex-1 overflow-y-auto px-3.5 pt-1 pb-3.5">
        {fresh !== null && (
          <div className="pt-2.5">
            {available(fresh) ? (
              <button type="button" data-testid="interval-add" className="h-8 w-full rounded-lg bg-ink text-[14px] font-medium text-canvas hover:bg-accent-strong" onClick={() => add(fresh)}>
                Add {intervalName(fresh)}
              </button>
            ) : (
              <p className="text-[13px] text-ink-muted">This chart has no bars to build {intervalName(fresh)} from.</p>
            )}
          </div>
        )}
        {fresh === null && found.length === 0 && <p className="pt-3 text-[13px] text-ink-muted">No interval like that. Type a number with s, m, h, D, W or M.</p>}
        {groups.map((g) => (
          <section key={g.label} aria-label={g.label}>
            <h3 className="pt-3 pb-1.5 text-[12px] text-ink-muted">{g.label}</h3>
            <div className="grid grid-cols-4 gap-1.5">
              {g.intervals.map((i) => (
                <Interval
                  key={i.tf}
                  tf={i.tf}
                  available={i.available}
                  live={live(i.tf)}
                  chosen={i.tf === timeframe}
                  starred={book.favorites.includes(i.tf)}
                  full={full}
                  editing={editing}
                  onPick={() => pick(i.tf)}
                  onStar={(on) => book.star(i.tf, on)}
                  onRemove={book.custom.includes(i.tf) && !isListed(i.tf) ? () => book.remove(i.tf) : null}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

interface IntervalProps {
  tf: string;
  available: boolean;
  live: boolean;
  chosen: boolean;
  starred: boolean;
  /** No more stars fit the toolbar. */
  full: boolean;
  editing: boolean;
  onPick: () => void;
  onStar: (on: boolean) => void;
  /** Takes one added by hand out of the menu. */
  onRemove: (() => void) | null;
}

function Interval({ tf, available, live, chosen, starred, full, editing, onPick, onStar, onRemove }: IntervalProps) {
  const name = intervalName(tf);
  const says = !available ? `${name}: this chart has no bars for it` : live ? `${name}, live` : `${name}, not live: saved bars`;
  const starSays = starred ? 'Take off the toolbar' : full ? `The toolbar has room for ${MAX_FAVORITES}` : 'Keep on the toolbar';
  return (
    <span className="group relative" title={editing ? starSays : says}>
      <button
        type="button"
        data-testid={`timeframe-option-${tf}`}
        data-interval={tf}
        data-live={available && live}
        aria-pressed={editing ? starred : chosen}
        aria-label={editing ? `${name}: ${starSays}` : says}
        disabled={editing ? full && !starred : !available}
        className={cn(
          'tnum flex h-[31px] w-full items-center justify-center gap-1.5 rounded-lg border text-[14px] outline-none focus-visible:ring-1 focus-visible:ring-ink disabled:pointer-events-none',
          chosen ? 'border-ink bg-ink font-semibold text-canvas focus-visible:ring-offset-2 focus-visible:ring-offset-panel-raised' : 'border-edge-strong text-ink hover:bg-panel-hover',
          !available && !chosen && 'text-ink-faint opacity-60',
        )}
        onClick={editing ? () => onStar(!starred) : onPick}
      >
        <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', available && live ? 'bg-up' : 'bg-ink-faint')} />
        {intervalLabel(tf)}
      </button>
      <button
        type="button"
        data-testid={`interval-star-${tf}`}
        aria-pressed={starred}
        aria-label={`${starSays}: ${name}`}
        title={starSays}
        tabIndex={editing ? -1 : undefined}
        disabled={full && !starred}
        className={cn(
          'absolute -top-1.5 -right-1.5 grid size-[18px] place-items-center text-ink outline-none focus-visible:opacity-100 disabled:hidden',
          !starred && !editing && 'opacity-0 group-hover:opacity-100',
        )}
        onClick={() => onStar(!starred)}
      >
        <Star className={cn('size-4 stroke-panel-raised', starred ? 'fill-ink' : 'fill-panel-raised stroke-ink-muted')} strokeWidth={1.75} />
      </button>
      {onRemove !== null && (
        <button
          type="button"
          data-testid={`interval-remove-${tf}`}
          aria-label={`Remove ${name}`}
          title="Remove from this menu"
          className={cn('absolute -top-1.5 -left-1.5 grid size-[18px] place-items-center rounded-full bg-edge-strong text-ink outline-none hover:bg-ink hover:text-canvas focus-visible:opacity-100', !editing && 'opacity-0 group-hover:opacity-100')}
          onClick={onRemove}
        >
          <X className="size-3" strokeWidth={2} />
        </button>
      )}
    </span>
  );
}
