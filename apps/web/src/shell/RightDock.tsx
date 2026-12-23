import {
  BellRing,
  BookOpen,
  CalendarDays,
  CalendarRange,
  ChartColumnStacked,
  Clock3,
  CloudOff,
  Grid3x3,
  Landmark,
  List,
  ListTree,
  Maximize2,
  Minimize2,
  LayoutGrid,
  SquareArrowOutUpRight,
  SquareCode,
  ScanSearch,
  ScrollText,
  ShieldAlert,
  Store,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { cn } from '../ui/cn.ts';
import { Tip } from '../ui/primitives.tsx';
import { isPageModule, type PageId } from './pages.ts';

/** The panels of the right rail, in rail order. */
export const MODULES = [
  { id: 'watchlist', label: 'Watchlist', icon: List, width: 372 },
  { id: 'book', label: 'Order book', icon: BookOpen, width: 372 },
  { id: 'objects', label: 'Objects and data', icon: ListTree, width: 372 },
  { id: 'scripts', label: 'Indicator editor', icon: SquareCode, width: 720 },
  { id: 'orderflow', label: 'Order flow and DOM', icon: ChartColumnStacked, width: 800 },
  { id: 'screener', label: 'Screener', icon: ScanSearch, width: 740 },
  { id: 'heatmap', label: 'Heatmap', icon: Grid3x3, width: 820 },
  { id: 'seasonals', label: 'Seasonals', icon: CalendarRange, width: 740 },
  { id: 'fundamentals', label: 'Fundamentals', icon: Landmark, width: 760 },
  { id: 'calendar', label: 'Economic calendar', icon: CalendarDays, width: 690 },
  { id: 'sessions', label: 'Sessions', icon: Clock3, width: 600 },
  { id: 'alerts', label: 'Alerts', icon: BellRing, width: 640 },
  { id: 'risk', label: 'Risk cockpit', icon: ShieldAlert, width: 980 },
  { id: 'collab', label: 'Multiplayer', icon: Users, width: 530 },
  { id: 'social', label: 'Social ledger', icon: ScrollText, width: 710 },
  { id: 'market', label: 'Marketplace', icon: Store, width: 780 },
  { id: 'workspace', label: 'Offline and sync', icon: CloudOff, width: 530 },
] as const satisfies readonly { id: string; label: string; icon: LucideIcon; width: number }[];
export type ModuleId = (typeof MODULES)[number]['id'];

/** Modules after which the rail leaves a gap: the market, finding ideas, acting on them, other people. */
const GROUP_ENDS: ReadonlySet<ModuleId> = new Set(['screener', 'sessions', 'collab']);

const HEADER_BUTTON = 'grid size-8 shrink-0 place-items-center rounded-lg text-ink-muted hover:bg-panel-hover hover:text-ink';

const WIDTHS_KEY = 'qt.shell.panel-widths';
const MIN_WIDTH = 300;

function loadWidths(): Partial<Record<ModuleId, number>> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(WIDTHS_KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) as Partial<Record<ModuleId, number>>;
  } catch {
    return {};
  }
}

interface ModulePanelProps {
  open: ModuleId | null;
  onOpen: (id: ModuleId | null) => void;
  onPage: (id: PageId) => void;
  children: ReactNode;
}

/** The panel beside the chart: resized by its left edge, each module remembering its width, or widened to 70 % of the window from its header. */
export function ModulePanel({ open, onOpen, onPage, children }: ModulePanelProps) {
  const [widths, setWidths] = useState(loadWidths);
  // A widened panel takes 70 % of the window (tables such as the calendar and screener results).
  const [wideId, setWideId] = useState<ModuleId | null>(null);
  const module = MODULES.find((m) => m.id === open) ?? null;
  const width = module === null ? 0 : (widths[module.id] ?? module.width);
  const wide = module !== null && wideId === module.id;
  const drag = useRef<{ x: number; width: number } | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(WIDTHS_KEY, JSON.stringify(widths));
    } catch {
      // Storage unavailable: widths last for this page.
    }
  }, [widths]);

  const onMove = useCallback(
    (event: PointerEvent) => {
      const start = drag.current;
      if (start === null || module === null) return;
      const max = Math.max(MIN_WIDTH, window.innerWidth - 480);
      const next = Math.round(Math.min(max, Math.max(MIN_WIDTH, start.width + (start.x - event.clientX))));
      setWidths((w) => ({ ...w, [module.id]: next }));
    },
    [module],
  );

  if (module === null) return null;
  return (
    <aside
      data-testid="module-panel"
      data-module={module.id}
      data-wide={wide}
      aria-label={module.label}
      className="relative flex min-h-0 shrink-0 flex-col border-l border-panel-edge bg-panel"
      style={{ width: wide ? 'min(70vw, calc(100vw - 160px))' : `min(${width}px, calc(100vw - 480px))` }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        data-testid="panel-resize"
        className="absolute inset-y-0 -left-[3px] z-30 w-[5px] cursor-col-resize hover:bg-edge-strong active:bg-ink-faint"
        onPointerDown={(e) => {
          // Dragging a widened panel starts from its drawn width and leaves the wide mode.
          const drawn = Math.round(e.currentTarget.parentElement?.getBoundingClientRect().width ?? width);
          drag.current = { x: e.clientX, width: wide ? drawn : width };
          setWideId(null);
          e.currentTarget.setPointerCapture(e.pointerId);
          const up = () => {
            drag.current = null;
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', up);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', up);
        }}
        onDoubleClick={() => setWidths((w) => ({ ...w, [module.id]: module.width }))}
      />
      {module.id !== 'watchlist' && (
        <header className="flex h-[50px] shrink-0 items-center gap-1 pr-2.5 pl-4">
          <h2 className="truncate text-[17px] font-semibold text-ink">{module.label}</h2>
          <div className="flex-1" />
          {isPageModule(module.id) && (
            <Tip label="Open in a tab">
              <button type="button" data-testid="panel-to-page" aria-label="Open in a tab" className={HEADER_BUTTON} onClick={() => onPage(module.id as PageId)}>
                <SquareArrowOutUpRight className="size-[17px]" strokeWidth={1.6} />
              </button>
            </Tip>
          )}
          <Tip label={wide ? 'Restore width' : 'Widen panel'}>
            <button
              type="button"
              data-testid="panel-wide"
              aria-pressed={wide}
              aria-label={wide ? 'Restore width' : 'Widen panel'}
              className={cn(HEADER_BUTTON, 'aria-pressed:text-ink')}
              onClick={() => setWideId(wide ? null : module.id)}
            >
              {wide ? <Minimize2 className="size-[17px]" strokeWidth={1.6} /> : <Maximize2 className="size-[17px]" strokeWidth={1.6} />}
            </button>
          </Tip>
          <button type="button" data-testid="panel-close" aria-label={`Close ${module.label}`} className={HEADER_BUTTON} onClick={() => onOpen(null)}>
            <X className="size-5" strokeWidth={1.6} />
          </button>
        </header>
      )}
      {/* Panels lay themselves out by the width they get (`@…` classes), not by the window. */}
      <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
    </aside>
  );
}

interface ModuleRailProps {
  open: ModuleId | null;
  /** The page in the chart's place. */
  page: PageId | null;
  onOpen: (id: ModuleId | null) => void;
  onPage: (id: PageId) => void;
  /** Modules with something new (a fired alert): a dot on their icon. */
  badges: ReadonlySet<ModuleId>;
}

/**
 * The icons at the far right, one per module. Clicking the open panel's icon closes it. The rail
 * keeps its place whether a chart or a page is open, so an icon never moves from under the pointer.
 */
export function ModuleRail({ open, page, onOpen, onPage, badges }: ModuleRailProps) {
  return (
    <nav data-testid="module-rail" aria-label="Panels" className="flex w-[54px] shrink-0 flex-col items-center gap-2 border-l border-panel-edge py-2">
      <div className="no-scrollbar flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto">
        {MODULES.map((m) => (
          <div key={m.id} className="contents">
            {GROUP_ENDS.has(m.id) && <span aria-hidden="true" className="h-2 shrink-0" />}
            <Tip label={m.label} side="left">
              <button
                type="button"
                data-testid={`panel-${m.id}`}
                aria-label={m.label}
                aria-pressed={open === m.id || page === m.id}
                className={cn(
                  'relative grid size-10 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-panel-hover hover:text-ink',
                  'aria-pressed:bg-strip aria-pressed:text-ink',
                )}
                onClick={() => onOpen(open === m.id ? null : m.id)}
              >
                <m.icon className="size-[23px]" strokeWidth={1.4} />
                {badges.has(m.id) && <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-warn" />}
              </button>
            </Tip>
          </div>
        ))}
      </div>
      <Tip label="All tools" side="left">
        <button
          type="button"
          data-testid="all-tools"
          aria-label="All tools"
          aria-pressed={page === 'home'}
          className="grid size-10 shrink-0 place-items-center rounded-full bg-ink text-canvas transition-colors hover:bg-accent-strong"
          onClick={() => onPage('home')}
        >
          <LayoutGrid className="size-5 fill-current" strokeWidth={1.2} />
        </button>
      </Tip>
    </nav>
  );
}
