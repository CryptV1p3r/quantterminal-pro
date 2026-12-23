import { GripVertical } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';

import { TOOL_LABELS, type ChartTool } from '../drawings/model.ts';
import { ToolIcon } from '../shell/toolIcons.tsx';
import type { ToolBarBook } from './toolBar.ts';

/** Room kept to the edges of the chart. */
const EDGE = 8;

const between = (low: number, value: number, high: number): number => Math.min(Math.max(low, value), Math.max(low, high));

/** Favorite drawing tools in a small bar over the chart. Its handle moves it anywhere on the chart, and it stays there. */
export function FavoriteTools({ bar, tool, onTool }: { bar: ToolBarBook; tool: ChartTool | null; onTool: (tool: ChartTool | null) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  /** Pixels free beside and below the bar. */
  const free = (): { w: number; h: number } => {
    const el = box.current;
    const parent = el?.parentElement ?? null;
    return el === null || parent === null ? { w: 0, h: 0 } : { w: parent.clientWidth - el.offsetWidth - 2 * EDGE, h: parent.clientHeight - el.offsetHeight - 2 * EDGE };
  };
  const put = (left: number, top: number) => {
    const el = box.current;
    if (el !== null) el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  };
  useLayoutEffect(() => {
    const place = () => {
      const { w, h } = free();
      put(EDGE + bar.x * Math.max(0, w), EDGE + bar.y * Math.max(0, h));
    };
    place();
    const parent = box.current?.parentElement;
    if (parent == null) return undefined;
    const observer = new ResizeObserver(place);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [bar.shown, bar.x, bar.y, bar.tools.length]);
  if (!bar.shown || bar.tools.length === 0) return null;
  return (
    <div ref={box} data-testid="tool-bar" role="toolbar" aria-label="Favorite drawing tools" className="absolute top-0 left-0 z-[4] flex h-11 items-center rounded-xl bg-panel-raised pr-1 shadow-[0_6px_20px_rgb(0_0_0/0.6)]">
      <span
        data-testid="tool-bar-handle"
        aria-hidden="true"
        className="grid h-full w-8 cursor-grab touch-none place-items-center text-ink-faint"
        onPointerDown={(e) => {
          const el = box.current;
          const parent = el?.parentElement;
          if (el === null || parent == null) return;
          const [own, around] = [el.getBoundingClientRect(), parent.getBoundingClientRect()];
          drag.current = { x: e.clientX, y: e.clientY, left: own.left - around.left, top: own.top - around.top };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const from = drag.current;
          if (from === null) return;
          const { w, h } = free();
          put(between(EDGE, from.left + e.clientX - from.x, EDGE + w), between(EDGE, from.top + e.clientY - from.y, EDGE + h));
        }}
        onPointerUp={(e) => {
          const from = drag.current;
          drag.current = null;
          if (from === null) return;
          const { w, h } = free();
          bar.move(w <= 0 ? 0 : between(0, (from.left + e.clientX - from.x - EDGE) / w, 1), h <= 0 ? 0 : between(0, (from.top + e.clientY - from.y - EDGE) / h, 1));
        }}
        onPointerCancel={() => (drag.current = null)}
      >
        <GripVertical className="size-[18px]" strokeWidth={1.8} />
      </span>
      {bar.tools.map((t) => (
        <button
          key={t}
          type="button"
          data-testid={`bar-tool-${t}`}
          aria-label={TOOL_LABELS[t]}
          aria-pressed={tool === t}
          className="grid h-10 w-[42px] place-items-center rounded-lg text-ink active:bg-panel-hover aria-pressed:text-mark"
          onClick={() => onTool(tool === t ? null : t)}
        >
          <ToolIcon tool={t} className="size-6" />
        </button>
      ))}
    </div>
  );
}
