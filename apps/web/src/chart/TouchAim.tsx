import { Check, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';

import { ANCHOR_COUNT, TOOL_LABELS, type ChartTool, type Point } from '../drawings/model.ts';
import { cn } from '../ui/cn.ts';
import { pinchedSpan, type LogicalSpan } from './pinch.ts';

/** Where the aim landed: on a bar, and at the price the label names. */
export interface Aimed extends Point {
  price: string;
  /** Points fixed so far. */
  placed: number;
}

/** What the aim needs of its chart. */
export interface AimTarget {
  /** The price pane in pixels. */
  size: () => { width: number; height: number };
  /** Shows the point at `p`, or with `fix` puts it there. */
  aim: (p: Point, fix: boolean) => Aimed | null;
  /** Ends a path at the points it has. */
  finish: () => void;
  span: () => LogicalSpan | null;
  show: (span: LogicalSpan) => void;
}

interface TouchAimProps {
  tool: ChartTool;
  target: AimTarget;
  onCancel: () => void;
}

/** A finger that moves less than this has tapped. */
const SLIP_PX = 8;
const TAP_MS = 450;

const pointsOf = (tool: ChartTool): number | 'path' => {
  if (tool === 'zoom' || tool === 'ruler') return 2;
  const count = ANCHOR_COUNT[tool];
  return count === 'free' ? 1 : count;
};

/**
 * Drawing with a finger, which would cover the place it points at: the crosshair stands on the
 * chart, a finger anywhere pushes it, and a tap anywhere puts a point under it. Two fingers move
 * and scale the chart meanwhile. A mouse points directly.
 */
export function TouchAim({ tool, target, onCancel }: TouchAimProps) {
  const area = useRef<HTMLDivElement>(null);
  const across = useRef<HTMLDivElement>(null);
  const down = useRef<HTMLDivElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  /** Where the aim is, before it settles on a bar or a price of the magnet. */
  const at = useRef<Point | null>(null);
  const fingers = useRef(new Map<number, Point>());
  const press = useRef<{ start: Point; from: Point; time: number; slipped: boolean } | null>(null);
  const pinch = useRef<{ span: LogicalSpan; before: readonly [number, number] } | null>(null);
  const [placed, setPlaced] = useState(0);
  const latest = useRef(target);
  latest.current = target;

  const paint = (fix = false) => {
    const p = at.current;
    const aimed = p === null ? null : latest.current.aim(p, fix);
    if (aimed === null || across.current === null || down.current === null || ring.current === null || label.current === null) return;
    const [x, y] = [Math.round(aimed.x), Math.round(aimed.y)];
    across.current.style.transform = `translateY(${y}px)`;
    down.current.style.transform = `translateX(${x}px)`;
    ring.current.style.transform = `translate(${x}px, ${y}px)`;
    label.current.style.transform = `translateY(${y}px) translateY(-50%)`;
    if (label.current.textContent !== aimed.price) label.current.textContent = aimed.price;
    setPlaced(aimed.placed);
  };
  const place = (p: Point, fix = false) => {
    const { width, height } = latest.current.size();
    at.current = { x: Math.min(Math.max(1, p.x), width - 1), y: Math.min(Math.max(1, p.y), height - 1) };
    paint(fix);
  };

  // It starts in the middle, and stays inside when the chart changes its size.
  useLayoutEffect(() => {
    const { width, height } = latest.current.size();
    place({ x: width / 2, y: height / 2 });
  }, []);
  useEffect(() => {
    const element = area.current;
    if (element === null) return undefined;
    const observer = new ResizeObserver(() => at.current !== null && place(at.current));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const local = (e: PointerEvent): Point => {
    const rect = area.current?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
  };
  const pair = (): readonly [number, number] | null => {
    const [a, b] = [...fingers.current.values()];
    return a === undefined || b === undefined ? null : [a.x, b.x];
  };
  const release = (e: PointerEvent, tapped: boolean) => {
    fingers.current.delete(e.pointerId);
    if (fingers.current.size === 1) pinch.current = null;
    if (fingers.current.size > 0) return;
    const pressed = press.current;
    press.current = null;
    if (tapped && pressed !== null && !pressed.slipped && e.timeStamp - pressed.time < TAP_MS && at.current !== null) place(at.current, true);
  };

  const { width, height } = target.size();
  const points = pointsOf(tool);
  return (
    <>
      <div
        ref={area}
        data-testid="touch-aim"
        data-tool={tool}
        data-placed={placed}
        className="absolute top-0 left-0 z-[3] touch-none overflow-hidden"
        style={{ width, height }}
        onPointerDown={(e) => {
          const p = local(e);
          e.currentTarget.setPointerCapture(e.pointerId);
          fingers.current.set(e.pointerId, p);
          if (e.pointerType === 'mouse') place(p);
          if (fingers.current.size === 1) press.current = { start: p, from: at.current ?? p, time: e.timeStamp, slipped: false };
          const both = pair();
          const span = latest.current.span();
          if (both === null || span === null) return;
          if (press.current !== null) press.current.slipped = true;
          pinch.current = { span, before: both };
        }}
        onPointerMove={(e) => {
          const p = local(e);
          if (fingers.current.has(e.pointerId)) fingers.current.set(e.pointerId, p);
          if (e.pointerType === 'mouse') return place(p);
          const [both, pinched, pressed] = [pair(), pinch.current, press.current];
          if (pinched !== null) {
            if (both === null) return;
            latest.current.show(pinchedSpan(pinched.span, latest.current.size().width, pinched.before, both));
            return paint();
          }
          if (pressed === null || !fingers.current.has(e.pointerId)) return;
          const [dx, dy] = [p.x - pressed.start.x, p.y - pressed.start.y];
          if (!pressed.slipped && Math.hypot(dx, dy) < SLIP_PX) return;
          pressed.slipped = true;
          place({ x: pressed.from.x + dx, y: pressed.from.y + dy });
        }}
        onPointerUp={(e) => release(e, true)}
        onPointerCancel={(e) => release(e, false)}
      >
        <div ref={across} className="pointer-events-none absolute top-0 left-0 h-px w-full bg-ink-muted" />
        <div ref={down} className="pointer-events-none absolute top-0 left-0 h-full w-px bg-ink-muted" />
        <div ref={ring} className="pointer-events-none absolute -top-[7px] -left-[7px] size-[15px] rounded-full border-2 border-mark bg-canvas/40" />
      </div>
      <span ref={label} data-testid="touch-aim-price" className="tnum pointer-events-none absolute top-0 right-0 z-[3] rounded-l bg-ink px-1.5 py-0.5 text-[12px] text-canvas" />
      <div className="pointer-events-none absolute inset-x-2 bottom-[38px] z-[4] flex justify-center">
        <div data-testid="aim-hint" className="pointer-events-auto flex min-h-11 max-w-full items-center gap-1 rounded-full bg-panel-raised pr-1 pl-4 text-ink shadow-[0_6px_20px_rgb(0_0_0/0.6)]">
          <span className="min-w-0 py-1 leading-[17px]">
            <span className="block truncate text-[14px] font-medium">
              {TOOL_LABELS[tool]}
              {points !== 1 && <span className="text-ink-muted">{points === 'path' ? `, point ${placed + 1}` : `, point ${Math.min(placed + 1, points)} of ${points}`}</span>}
            </span>
            <span className="block truncate text-[12.5px] text-ink-muted">Drag to aim, tap to set the point</span>
          </span>
          {points === 'path' && (
            <button type="button" data-testid="aim-done" aria-label="End the path here" disabled={placed < 2} className={cn(ROUND, 'ml-1')} onClick={target.finish}>
              <Check className="size-5" strokeWidth={1.8} />
            </button>
          )}
          <button type="button" data-testid="aim-cancel" aria-label="Stop drawing" className={cn(ROUND, points !== 'path' && 'ml-1')} onClick={onCancel}>
            <X className="size-5" strokeWidth={1.7} />
          </button>
        </div>
      </div>
    </>
  );
}

const ROUND = 'grid size-10 shrink-0 place-items-center rounded-full text-ink active:bg-panel-hover disabled:text-ink-faint';
