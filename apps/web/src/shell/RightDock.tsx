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

/** The panels of the right rail, in rail order. */
export const MODULES = [
  { id: 'watchlist', label: 'Watchlist', icon: List, width: 312 },
  { id: 'book', label: 'Order book', icon: BookOpen, width: 312 },
  { id: 'objects', label: 'Objects and data', icon: ListTree, width: 320 },
  { id: 'orderflow', label: 'Order flow and DOM', icon: ChartColumnStacked, width: 700 },
  { id: 'screener', label: 'Screener', icon: ScanSearch, width: 640 },
  { id: 'heatmap', label: 'Heatmap', icon: Grid3x3, width: 720 },
  { id: 'seasonals', label: 'Seasonals', icon: CalendarRange, width: 640 },
  { id: 'fundamentals', label: 'Fundamentals', icon: Landmark, width: 660 },
  { id: 'calendar', label: 'Economic calendar', icon: CalendarDays, width: 600 },
  { id: 'sessions', label: 'Sessions', icon: Clock3, width: 520 },
  { id: 'alerts', label: 'Alerts', icon: BellRing, width: 560 },
  { id: 'risk', label: 'Risk cockpit', icon: ShieldAlert, width: 860 },
  { id: 'collab', label: 'Multiplayer', icon: Users, width: 460 },
  { id: 'social', label: 'Social ledger', icon: ScrollText, width: 620 },
  { id: 'market', label: 'Marketplace', icon: Store, width: 680 },
  { id: 'workspace', label: 'Offline and sync', icon: CloudOff, width: 460 },
] as const satisfies readonly { id: string; label: string; icon: LucideIcon; width: number }[];
export type ModuleId = (typeof MODULES)[number]['id'];

/** Modules after which the rail leaves a gap: the market, finding ideas, acting on them, other people. */
const GROUP_ENDS: ReadonlySet<ModuleId> = new Set(['screener', 'sessions', 'collab']);

const WIDTHS_KEY = 'qt.shell.panel-widths';
const MIN_WIDTH = 260;

function loadWidths(): Partial<Record<ModuleId, number>> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(WIDTHS_KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) as Partial<Record<ModuleId, number>>;
  } catch {
    return {};
  }
}

interface RightDockProps {
  open: ModuleId | null;
  onOpen: (id: ModuleId | null) => void;
  /** Modules with something new (a fired alert): a dot on their rail icon. */
  badges: ReadonlySet<ModuleId>;
  children: ReactNode;
}

/**
 * The right side: the open panel (resizable by its left edge, each module remembers its width,
 * and widened to 70 % of the window from its header) and the far-right rail of module icons. Clicking the open module's icon collapses the panel.
 */
export function RightDock({ open, onOpen, badges, children }: RightDockProps) {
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

  return (
    <>
      {module !== null && (
        <aside
          data-testid="module-panel"
          data-module={module.id}
          data-wide={wide}
          aria-label={module.label}
          className="relative ml-1.5 flex min-h-0 shrink-0 flex-col rounded-xl bg-panel"
          style={{ width: wide ? 'min(70vw, calc(100vw - 160px))' : `min(${width}px, calc(100vw - 480px))` }}
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize panel"
            data-testid="panel-resize"
            className="absolute inset-y-3 -left-1.5 z-10 w-1.5 cursor-col-resize rounded-full hover:bg-edge-strong active:bg-ink-faint"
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
            <header className="flex h-11 shrink-0 items-center gap-1 pr-2 pl-3.5">
              <h2 className="text-[13px] font-semibold text-ink">{module.label}</h2>
              <div className="flex-1" />
              <Tip label={wide ? 'Restore width' : 'Widen panel'}>
                <button
                  type="button"
                  data-testid="panel-wide"
                  aria-pressed={wide}
                  aria-label={wide ? 'Restore width' : 'Widen panel'}
                  className="grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink aria-pressed:text-ink"
                  onClick={() => setWideId(wide ? null : module.id)}
                >
                  {wide ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
                </button>
              </Tip>
              <button type="button" data-testid="panel-close" aria-label={`Close ${module.label}`} className="grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={() => onOpen(null)}>
                <X className="size-4" />
              </button>
            </header>
          )}
          {/* Panels lay themselves out by the width they get (`@…` classes), not by the window. */}
          <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
        </aside>
      )}
      <nav data-testid="module-rail" aria-label="Panels" className="no-scrollbar flex w-11 shrink-0 flex-col items-center gap-0.5 overflow-y-auto">
        {MODULES.map((m) => (
          <div key={m.id} className="contents">
            {GROUP_ENDS.has(m.id) && <span aria-hidden="true" className="h-2 shrink-0" />}
            <Tip label={m.label} side="left">
              <button
                type="button"
                data-testid={`panel-${m.id}`}
                aria-label={m.label}
                aria-pressed={open === m.id}
                className={cn(
                  'relative grid size-9 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-panel-hover hover:text-ink',
                  'aria-pressed:bg-panel-raised aria-pressed:text-ink',
                )}
                onClick={() => onOpen(open === m.id ? null : m.id)}
              >
                <m.icon className="size-[18px]" strokeWidth={1.5} />
                {badges.has(m.id) && <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-warn" />}
              </button>
            </Tip>
          </div>
        ))}
      </nav>
    </>
  );
}
