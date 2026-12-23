import { ArrowUpDown, FlaskConical, MoreVertical, PencilLine, Plus, Search, Star, Trash2, WandSparkles, type LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuItem, MenuRadioGroup, MenuRadioItem, MenuTrigger, Tip } from '../ui/primitives.tsx';
import type { LayoutBook, NamedLayout } from '../workspace/layoutBook.ts';
import { LAYOUTS } from '../workspace/layouts.ts';
import { LayoutIcon } from './icons.tsx';
import { NameDialog } from './LayoutMenu.tsx';
import { MODULES } from './RightDock.tsx';
import { ToolArt, type ToolId } from './toolArt.tsx';

const icon = (id: string): LucideIcon => MODULES.find((m) => m.id === id)?.icon ?? Search;

/** The tools, the most used first. `words` are other names someone may type for them. */
const TOOLS: readonly { id: ToolId; label: string; icon: LucideIcon; words: string }[] = [
  { id: 'heatmap', label: 'Heatmaps', icon: icon('heatmap'), words: 'stocks crypto coins etf sectors treemap' },
  { id: 'screener', label: 'Screener', icon: icon('screener'), words: 'scan filter find' },
  { id: 'calendar', label: 'Economic calendar', icon: icon('calendar'), words: 'macro events cpi fomc' },
  { id: 'tester', label: 'Strategy Tester', icon: FlaskConical, words: 'backtest python typescript' },
  { id: 'scripts', label: 'Indicator editor', icon: icon('scripts'), words: 'pine script code custom own' },
  { id: 'risk', label: 'Risk cockpit', icon: icon('risk'), words: 'portfolio var stress correlation' },
  { id: 'orderflow', label: 'Order flow', icon: icon('orderflow'), words: 'footprint dom ladder cvd' },
  { id: 'agent', label: 'Chart to backtest', icon: WandSparkles, words: 'agent pattern certificate' },
  { id: 'seasonals', label: 'Seasonals', icon: icon('seasonals'), words: 'months years' },
  { id: 'fundamentals', label: 'Fundamentals', icon: icon('fundamentals'), words: 'income balance sheet company' },
  { id: 'alerts', label: 'Alerts', icon: icon('alerts'), words: 'price notify webhook' },
  { id: 'sessions', label: 'Sessions', icon: icon('sessions'), words: 'london asia vwap hours' },
  { id: 'collab', label: 'Multiplayer', icon: icon('collab'), words: 'rooms voice comments' },
  { id: 'social', label: 'Social ledger', icon: icon('social'), words: 'signals leaderboard reputation' },
  { id: 'market', label: 'Marketplace', icon: icon('market'), words: 'strategies indicators copy' },
  { id: 'workspace', label: 'Offline and sync', icon: icon('workspace'), words: 'devices' },
];

type LayoutSort = 'recent' | 'name';
const SORTS: Record<LayoutSort, string> = { recent: 'Last saved first', name: 'By name' };
const SORT_KEY = 'qt.home.sort';
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function loadSort(): LayoutSort {
  try {
    return window.localStorage.getItem(SORT_KEY) === 'name' ? 'name' : 'recent';
  } catch {
    return 'recent';
  }
}

/** `BTCUSDT, 1h, Dec 21, 2026`: what a layout's main chart shows and when it was saved. */
export function layoutLine(layout: NamedLayout): string {
  const main = layout.saved.panes[layout.saved.active] ?? layout.saved.panes[0];
  return [main?.instrument?.split('@')[0], main?.timeframe, day.format(layout.savedAt)].filter((x) => typeof x === 'string').join(', ');
}

interface NewTabPageProps {
  book: LayoutBook;
  /** The named layout that is open. */
  current: string | null;
  onLayout: (layout: NamedLayout) => void;
  /** Starts a layout with one empty chart. */
  onNewLayout: (name: string) => void;
  /** Opens symbol search, with a text when one was typed here. */
  onSymbol: (text: string) => void;
  onTool: (id: ToolId) => void;
}

const DASHED = 'flex h-[124px] items-center justify-center gap-3.5 rounded-2xl border border-dashed border-edge-strong px-4 text-[17px] font-medium text-ink transition-colors hover:border-ink-muted hover:bg-panel-raised/60';
const FIRST_LAYOUTS = 7;

/** What `+` opens: saved layouts, a new one, a symbol, and every tool as a page. */
export function NewTabPage({ book, current, onLayout, onNewLayout, onSymbol, onTool }: NewTabPageProps) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<LayoutSort>(loadSort);
  const [all, setAll] = useState(false);
  const [naming, setNaming] = useState<NamedLayout | 'new' | null>(null);
  useEffect(() => {
    try {
      window.localStorage.setItem(SORT_KEY, sort);
    } catch {
      // Storage unavailable: the order lasts for this page.
    }
  }, [sort]);

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const layouts = book.layouts
    .filter((l) => matches(`${l.name} ${l.saved.panes.map((p) => p.instrument ?? '').join(' ')}`))
    .toSorted((a, b) => Number(b.starred) - Number(a.starred) || (sort === 'name' ? a.name.localeCompare(b.name) : b.savedAt - a.savedAt));
  const shown = all || words.length > 0 ? layouts : layouts.slice(0, FIRST_LAYOUTS);
  const tools = TOOLS.filter((t) => matches(`${t.label} ${t.words}`));

  return (
    <div data-testid="new-tab-page" className="@container h-full overflow-y-auto bg-canvas">
      <section aria-label="Layouts" className="mx-auto max-w-[1800px] px-6 pt-10 pb-16 @[1000px]:px-12">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="mr-auto text-[32px] leading-tight font-semibold tracking-[-0.01em] text-ink">Layouts</h1>
          <form
            role="search"
            className="relative w-full @[760px]:w-[420px]"
            onSubmit={(e) => {
              e.preventDefault();
              const [layout, tool] = [layouts[0], tools[0]];
              if (words.length === 0) return;
              if (layout !== undefined) onLayout(layout);
              else if (tool !== undefined) onTool(tool.id);
              else onSymbol(query.trim());
            }}
          >
            <Search className="pointer-events-none absolute top-1/2 left-4 size-5 -translate-y-1/2 text-ink-muted" strokeWidth={1.6} />
            <input
              data-testid="home-search"
              aria-label="Search layouts, tools and symbols"
              placeholder="Search"
              className="h-11 w-full rounded-full bg-strip pr-4 pl-12 text-[16px] text-ink placeholder:text-ink-muted"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </form>
          <Menu modal={false}>
            <Tip label={SORTS[sort]}>
              <MenuTrigger asChild>
                <button type="button" data-testid="home-sort" aria-label="Sort layouts" className="grid h-11 w-14 shrink-0 place-items-center rounded-full border-2 border-strip text-ink hover:bg-panel-hover data-[state=open]:bg-panel-hover">
                  <ArrowUpDown className="size-5" strokeWidth={1.6} />
                </button>
              </MenuTrigger>
            </Tip>
            <MenuContent align="end">
              <MenuRadioGroup value={sort} onValueChange={(v) => setSort(v as LayoutSort)}>
                {(Object.keys(SORTS) as LayoutSort[]).map((s) => (
                  <MenuRadioItem key={s} value={s} data-testid={`home-sort-${s}`}>
                    {SORTS[s]}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuContent>
          </Menu>
        </div>

        <div className="mt-7 grid grid-cols-[repeat(auto-fill,minmax(min(270px,100%),1fr))] gap-5">
          {words.length === 0 && (
            <button type="button" data-testid="home-new-layout" className={DASHED} onClick={() => setNaming('new')}>
              <Plus className="size-6" strokeWidth={1.5} />
              Create new layout
            </button>
          )}
          <button type="button" data-testid="home-symbol" className={DASHED} onClick={() => onSymbol(query.trim())}>
            <Search className="size-[22px] shrink-0" strokeWidth={1.5} />
            <span className="truncate">{words.length === 0 ? 'Open a symbol' : `Find symbol ${query.trim()}`}</span>
          </button>
          {shown.map((l) => (
            <LayoutCard key={l.id} layout={l} open={l.id === current} onOpen={() => onLayout(l)} onStar={() => book.star(l.id, !l.starred)} onRename={() => setNaming(l)} onRemove={() => book.remove(l.id)} />
          ))}
        </div>
        {shown.length < layouts.length && (
          <button type="button" data-testid="home-all-layouts" className="mt-5 h-9 rounded-full bg-panel-raised px-4 text-[14px] text-ink hover:bg-panel-hover" onClick={() => setAll(true)}>
            Show all {layouts.length} layouts
          </button>
        )}
      </section>

      <section aria-label="Tools" className="relative">
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[170px] bg-[linear-gradient(90deg,transparent,#06444a_9%,#0a2f7c_48%,#450a63_90%,transparent)] [mask-image:linear-gradient(black,rgb(0_0_0/0.55)_30%,rgb(0_0_0/0.18)_65%,transparent)]" />
        <div className="relative mx-auto grid max-w-[1800px] grid-cols-[repeat(auto-fill,minmax(min(236px,100%),1fr))] gap-5 px-6 pt-[72px] pb-16 @[1000px]:px-12">
          {tools.map((t) => (
            <button
              key={t.id}
              type="button"
              data-testid="tool-card"
              data-tool={t.id}
              className="group overflow-hidden rounded-2xl border border-strip bg-canvas text-left transition-colors hover:border-ink-faint"
              onClick={() => onTool(t.id)}
            >
              <span className="relative block aspect-[300/178] overflow-hidden bg-[#0f0f0f]">
                <ToolArt id={t.id} />
                <span className="absolute inset-0 bg-[linear-gradient(180deg,transparent_55%,#0f0f0f)]" />
                <span className="absolute top-1/2 left-1/2 grid size-[84px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[22px] bg-[linear-gradient(160deg,#383838,#232323)] text-white shadow-[0_10px_30px_rgb(0_0_0/0.65)] transition-transform group-hover:scale-105">
                  <t.icon className="size-10" strokeWidth={1.6} />
                </span>
              </span>
              <span className="block truncate px-4 py-4 text-[16.5px] font-medium text-ink">{t.label}</span>
            </button>
          ))}
          {tools.length === 0 && <p className="text-[15px] text-ink-muted">No tool goes by that name.</p>}
        </div>
      </section>

      {naming !== null && (
        <NameDialog
          title={naming === 'new' ? 'New layout' : 'Rename layout'}
          action={naming === 'new' ? 'Create' : 'Rename'}
          initial={naming === 'new' ? '' : naming.name}
          taken={book.layouts.filter((l) => naming === 'new' || l.id !== naming.id).map((l) => l.name)}
          onName={(name) => (naming === 'new' ? onNewLayout(name) : book.rename(naming.id, name))}
          onClose={() => setNaming(null)}
        />
      )}
    </div>
  );
}

interface LayoutCardProps {
  layout: NamedLayout;
  open: boolean;
  onOpen: () => void;
  onStar: () => void;
  onRename: () => void;
  onRemove: () => void;
}

function LayoutCard({ layout, open, onOpen, onStar, onRename, onRemove }: LayoutCardProps) {
  const shape = LAYOUTS.find((l) => l.id === layout.saved.layoutId);
  return (
    <div data-testid="layout-card" data-name={layout.name} data-open={open} className={cn('relative h-[124px] rounded-2xl border transition-colors hover:border-ink-muted hover:bg-panel-raised/60', open ? 'border-ink-faint' : 'border-edge-strong')}>
      <button type="button" aria-label={`Open ${layout.name}`} className="absolute inset-0 rounded-2xl" onClick={onOpen} />
      <button
        type="button"
        data-testid="layout-card-star"
        aria-pressed={layout.starred}
        aria-label={layout.starred ? `Take ${layout.name} out of the first places` : `Keep ${layout.name} first`}
        title={layout.starred ? 'Kept first' : 'Keep first'}
        className="absolute top-3 left-3 grid size-8 place-items-center rounded-lg text-ink-faint hover:bg-panel-hover hover:text-ink"
        onClick={onStar}
      >
        <Star className={cn('size-[19px]', layout.starred && 'fill-warn text-warn')} strokeWidth={1.6} />
      </button>
      {shape !== undefined && shape.cells.length > 1 && <LayoutIcon layout={shape} className="pointer-events-none absolute top-4.5 right-5 size-5 text-ink-faint" />}
      <div className="pointer-events-none absolute inset-x-4.5 bottom-4 pr-9">
        <div className="truncate text-[17px] font-medium text-ink">{layout.name}</div>
        <div className="tnum truncate text-[14px] text-ink-muted">{layoutLine(layout)}</div>
      </div>
      <Menu modal={false}>
        <MenuTrigger asChild>
          <button type="button" data-testid="layout-card-menu" aria-label={`More for ${layout.name}`} className="absolute right-2.5 bottom-3 grid size-8 place-items-center rounded-lg text-ink hover:bg-panel-hover data-[state=open]:bg-panel-hover">
            <MoreVertical className="size-5" strokeWidth={2} />
          </button>
        </MenuTrigger>
        <MenuContent align="end">
          <MenuItem data-testid="layout-card-rename" onSelect={onRename}>
            <PencilLine />
            Rename
          </MenuItem>
          <MenuItem data-testid="layout-card-remove" onSelect={onRemove}>
            <Trash2 />
            Delete
          </MenuItem>
        </MenuContent>
      </Menu>
    </div>
  );
}
