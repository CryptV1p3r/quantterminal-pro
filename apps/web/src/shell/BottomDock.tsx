import { useEffect, useRef, useState, type ReactNode } from 'react';

import type { DockId } from './BottomBar.tsx';

const HEIGHTS_KEY = 'qt.shell.dock-heights';
const MIN_HEIGHT = 160;
/** Height of a tab before it is resized, as a share of the window. */
const DEFAULT_SHARE: Record<DockId, number> = { tester: 0.46, agent: 0.62, trade: 0.4, replay: 0.32 };

function loadHeights(): Partial<Record<DockId, number>> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(HEIGHTS_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: Partial<Record<DockId, number>> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (k in DEFAULT_SHARE && typeof v === 'number' && Number.isFinite(v)) out[k as DockId] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * The bottom dock under the chart: one tab at a time (its tabs live in the bottom bar), resized
 * by dragging its top edge, each tab remembering its height. Double-click the edge to reset.
 */
export function BottomDock({ tab, children }: { tab: DockId; children: ReactNode }) {
  const [heights, setHeights] = useState(loadHeights);
  const [viewport, setViewport] = useState(() => window.innerHeight);
  const drag = useRef<{ y: number; height: number } | null>(null);
  useEffect(() => {
    const onResize = () => setViewport(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem(HEIGHTS_KEY, JSON.stringify(heights));
    } catch {
      // Storage unavailable: heights last for this page.
    }
  }, [heights]);
  const max = Math.max(MIN_HEIGHT, viewport - 220);
  const height = Math.min(max, Math.max(MIN_HEIGHT, heights[tab] ?? Math.round(viewport * DEFAULT_SHARE[tab])));

  return (
    <section data-testid="dock" data-tab={tab} className="relative flex shrink-0 flex-col overflow-hidden border-t border-panel-edge bg-panel" style={{ height }}>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize bottom panel"
        data-testid="dock-resize"
        className="absolute inset-x-3 top-0 z-10 h-1.5 cursor-row-resize rounded-full hover:bg-edge-strong active:bg-ink-faint"
        onPointerDown={(e) => {
          drag.current = { y: e.clientY, height };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const start = drag.current;
          if (start === null) return;
          const next = Math.round(Math.min(max, Math.max(MIN_HEIGHT, start.height + (start.y - e.clientY))));
          setHeights((h) => ({ ...h, [tab]: next }));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onDoubleClick={() =>
          setHeights((h) => {
            const { [tab]: _, ...rest } = h;
            return rest;
          })
        }
      />
      <div className={tab === 'agent' ? 'min-h-0 flex-1 overflow-hidden' : 'min-h-0 flex-1 overflow-auto'}>{children}</div>
    </section>
  );
}
