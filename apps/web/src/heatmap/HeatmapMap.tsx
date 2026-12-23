import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type Ref } from 'react';

import { cn } from '../ui/cn.ts';
import type { Rect } from './treemap.ts';
import { cameraOn, clampCamera, groupOnScreen, hitTest, layoutMap, neighbour, tileOnScreen, WHOLE, zoomAt, type Camera, type Direction, type PlacedGroup } from './layout.ts';
import { logos } from './logos.ts';
import type { Tile } from './model.ts';
import { forgetWidths, formatFigure, paintMap, type MapLook } from './paint.ts';
import { TileCard } from './TileCard.tsx';

export interface MapHandle {
  zoom: (factor: number) => void;
  whole: () => void;
  /** Brings a tile into view and picks it. */
  find: (id: string) => void;
  /** The map as it is on screen, drawn anew without the marks of the pointer. */
  picture: (ratio: number) => HTMLCanvasElement | null;
}

interface HeatmapMapProps {
  ref?: Ref<MapHandle>;
  tiles: readonly Tile[];
  look: MapLook;
  /** Only tiles of this colour step stand out, −3 to 3. */
  step: number | null;
  label: string;
  /** Changes when another map is shown: it starts whole and with nothing picked. */
  mapKey: string;
  onOpenGroup: (label: string) => void;
  onOpenTile: (tile: Tile) => void;
  onZoomed: (zoomed: boolean) => void;
}

const ZOOM_MS = 170;
/** How far a press may wander and still be a click; a fingertip rolls further than a mouse. */
const CLICK_SLACK = { mouse: 4, touch: 10 };
const KEYS: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The map itself, one canvas: the wheel or a pinch zooms where the pointer is, dragging moves a
 * zoomed map, hovering shows a card and a click keeps it, a double click or Enter opens the chart
 * and the arrow keys walk from tile to tile.
 */
export function HeatmapMap({ ref, tiles, look, step, label, mapKey, onOpenGroup, onOpenTile, onZoomed }: HeatmapMapProps) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hover, setHover] = useState<{ tile: Tile; x: number; y: number } | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [overHeader, setOverHeader] = useState(false);
  const [camera, setCameraState] = useState<Camera>(WHOLE);
  const latestCamera = useRef(camera);
  const setCamera = useCallback((next: Camera) => {
    latestCamera.current = next;
    setCameraState(next);
  }, []);

  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return undefined;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);

  const groups = useMemo(() => (size.w < 2 || size.h < 2 ? [] : layoutMap(tiles, size.w, size.h)), [tiles, size]);
  const latest = useRef({ groups, size });
  latest.current = { groups, size };
  useEffect(() => {
    setCamera(WHOLE);
    setPicked(null);
    setHover(null);
  }, [mapKey, setCamera]);
  // A smaller window may not show what the camera looks at.
  useEffect(() => setCamera(clampCamera(latestCamera.current, size.w, size.h)), [size, setCamera]);
  useEffect(() => onZoomed(camera.k > 1.001), [camera.k > 1.001, onZoomed]);

  // Drawn at most once a frame: when anything changed, and when a logo or the type arrives.
  const scene = { groups, camera, width: size.w, height: size.h, hovered: hover?.tile.id ?? null, selected: picked, step, ...look };
  const latestScene = useRef(scene);
  latestScene.current = scene;
  const frame = useRef(0);
  const draw = useCallback(() => {
    if (frame.current !== 0) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const el = canvas.current;
      const s = latestScene.current;
      const ctx = el?.getContext('2d', { alpha: false }) ?? null;
      if (el === null || ctx === null || s.width === 0) return;
      const ratio = window.devicePixelRatio;
      const [w, h] = [Math.round(s.width * ratio), Math.round(s.height * ratio)];
      if (el.width !== w || el.height !== h) [el.width, el.height] = [w, h];
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      paintMap(ctx, { ...s, ratio }, logos);
    });
  }, []);
  useEffect(draw);
  useEffect(() => {
    const off = logos.onReady(draw);
    void document.fonts.ready.then(() => {
      forgetWidths();
      draw();
    });
    return () => {
      off();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [draw]);

  // -- moving the camera -------------------------------------------------------------------------

  const gliding = useRef(0);
  const glide = useCallback(
    (to: Camera) => {
      cancelAnimationFrame(gliding.current);
      const from = latestCamera.current;
      const began = performance.now();
      const move = (now: number) => {
        const t = calm() ? 1 : Math.min(1, (now - began) / ZOOM_MS);
        const eased = 1 - (1 - t) ** 3;
        setCamera({ k: from.k + (to.k - from.k) * eased, x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased });
        if (t < 1) gliding.current = requestAnimationFrame(move);
      };
      gliding.current = requestAnimationFrame(move);
    },
    [setCamera],
  );
  useEffect(() => () => cancelAnimationFrame(gliding.current), []);

  useEffect(() => {
    const el = box.current;
    if (el === null) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      cancelAnimationFrame(gliding.current);
      const { left, top } = el.getBoundingClientRect();
      const { w, h } = latest.current.size;
      // A trackpad pinch arrives as a wheel with Ctrl and small steps.
      const speed = event.ctrlKey ? 0.012 : event.deltaMode === 0 ? 0.0016 : 0.05;
      setHover(null);
      setCamera(zoomAt(latestCamera.current, Math.exp(-event.deltaY * speed), event.clientX - left, event.clientY - top, w, h));
    };
    // React listens passively, which could not keep the page from scrolling.
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [setCamera]);

  const zoom = (factor: number) => glide(zoomAt(latestCamera.current, factor, size.w / 2, size.h / 2, size.w, size.h));
  const find = (id: string) => {
    const to = cameraOn(groups, id, size.w, size.h);
    if (to === null) return;
    setHover(null);
    setPicked(id);
    glide(to);
  };
  useImperativeHandle(ref, () => ({
    zoom,
    whole: () => glide(WHOLE),
    find,
    picture: (ratio) => {
      if (size.w === 0) return null;
      const out = document.createElement('canvas');
      out.width = Math.round(size.w * ratio);
      out.height = Math.round(size.h * ratio);
      const ctx = out.getContext('2d', { alpha: false });
      if (ctx === null) return null;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      paintMap(ctx, { ...latestScene.current, hovered: null, selected: null, ratio }, logos);
      return out;
    },
  }));

  // -- pointer -------------------------------------------------------------------------------------

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const press = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const local = (event: { clientX: number; clientY: number }) => {
    const { left, top } = (box.current as HTMLDivElement).getBoundingClientRect();
    return { x: event.clientX - left, y: event.clientY - top };
  };
  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    cancelAnimationFrame(gliding.current);
    const at = local(event);
    pointers.current.set(event.pointerId, at);
    press.current = { ...at, moved: pointers.current.size > 1 };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const at = local(event);
    const before = pointers.current.get(event.pointerId);
    const { groups: placed, size: s } = latest.current;
    if (before === undefined) {
      const hit = hitTest(placed, latestCamera.current, at.x, at.y);
      setOverHeader(hit?.kind === 'header');
      setHover(hit?.kind === 'tile' && event.pointerType === 'mouse' ? { tile: hit.tile, ...at } : null);
      return;
    }
    const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
    pointers.current.set(event.pointerId, at);
    const down = press.current;
    if (down !== null && !down.moved && Math.hypot(at.x - down.x, at.y - down.y) > (event.pointerType === 'mouse' ? CLICK_SLACK.mouse : CLICK_SLACK.touch)) down.moved = true;
    if (down?.moved !== true) return;
    setHover(null);
    const c = latestCamera.current;
    if (other === undefined) {
      setCamera(clampCamera({ k: c.k, x: c.x + at.x - before.x, y: c.y + at.y - before.y }, s.w, s.h));
      return;
    }
    const spread = Math.hypot(at.x - other.x, at.y - other.y) / Math.max(1, Math.hypot(before.x - other.x, before.y - other.y));
    setCamera(zoomAt(c, spread, (at.x + other.x) / 2, (at.y + other.y) / 2, s.w, s.h));
  };
  const onPointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    const down = press.current;
    pointers.current.delete(event.pointerId);
    if (pointers.current.size > 0) return;
    press.current = null;
    if (down === null || down.moved || event.type === 'pointercancel') return;
    const hit = hitTest(groups, latestCamera.current, down.x, down.y);
    if (hit?.kind === 'header') onOpenGroup(hit.group);
    else setPicked(hit?.kind === 'tile' && hit.tile.id !== picked ? hit.tile.id : null);
  };
  const onDoubleClick = (event: React.MouseEvent) => {
    const at = local(event);
    const hit = hitTest(groups, latestCamera.current, at.x, at.y);
    if (hit?.kind === 'tile') openTile(hit.tile);
  };
  const openTile = (tile: Tile) => (tile.instrument === null ? setPicked(tile.id) : onOpenTile(tile));

  const pickedTile = useMemo(() => (picked === null ? null : (tiles.find((t) => t.id === picked) ?? null)), [tiles, picked]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
    const direction = KEYS[event.key];
    if (direction !== undefined) {
      const next = neighbour(groups, picked, direction);
      if (next !== null) {
        setHover(null);
        setPicked(next.id);
        // Off screen, or too small to read in a zoomed map: go there.
        const rect = rectOf(groups, latestCamera.current, next.id);
        if (rect !== null && (rect.x < 0 || rect.y < 0 || rect.x + rect.w > size.w || rect.y + rect.h > size.h)) glide(cameraOn(groups, next.id, size.w, size.h) ?? WHOLE);
      }
    } else if (event.key === 'Enter' && pickedTile !== null) openTile(pickedTile);
    else if (event.key === '+' || event.key === '=') zoom(1.6);
    else if (event.key === '-') zoom(1 / 1.6);
    else if (event.key === '0') glide(WHOLE);
    else if (event.key === 'Escape' && (picked !== null || camera.k > 1)) {
      setPicked(null);
      glide(WHOLE);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const pickedRect = pickedTile === null ? null : rectOf(groups, camera, pickedTile.id);
  const card = pickedTile !== null && pickedRect !== null ? { tile: pickedTile, near: pickedRect, pinned: true } : hover === null ? null : { tile: hover.tile, near: { x: hover.x, y: hover.y, w: 0, h: 0 }, pinned: false };

  return (
    <div
      ref={box}
      data-testid="heatmap"
      data-zoom={camera.k.toFixed(2)}
      data-picked={picked ?? ''}
      data-hovered={hover?.tile.id ?? ''}
      tabIndex={0}
      role="application"
      aria-label={`${label}. Arrow keys move between markets, Enter opens a chart, plus and minus zoom.`}
      className="relative size-full overflow-hidden outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--color-ink-muted)]"
      onKeyDown={onKeyDown}
    >
      <canvas
        ref={canvas}
        className={cn('absolute inset-0 size-full touch-none', overHeader ? 'cursor-pointer' : camera.k > 1.001 ? 'cursor-grab active:cursor-grabbing' : 'cursor-default')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => {
          setHover(null);
          setOverHeader(false);
        }}
        onDoubleClick={onDoubleClick}
      />
      {card !== null && <Floating near={card.near} within={size} pinned={card.pinned} tile={card.tile} onOpen={card.pinned ? () => onOpenTile(card.tile) : undefined} />}
      <p aria-live="polite" className="sr-only">
        {pickedTile === null ? '' : `${pickedTile.label}, ${pickedTile.name}, ${formatFigure(pickedTile.value)}`}
      </p>
    </div>
  );
}

function rectOf(groups: readonly PlacedGroup[], camera: Camera, id: string): Rect | null {
  for (const group of groups) {
    const found = group.tiles.find((t) => t.tile.id === id);
    if (found !== undefined) return tileOnScreen(found.at, groupOnScreen(group, camera).inner);
  }
  return null;
}

/** The card beside a tile or the pointer, on the side that has room. */
function Floating({ near, within, pinned, tile, onOpen }: { near: Rect; within: { w: number; h: number }; pinned: boolean; tile: Tile; onOpen: (() => void) | undefined }) {
  const ref = useRef<HTMLDivElement>(null);
  const [own, setOwn] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el !== null) setOwn((prev) => (prev !== null && prev.w === el.offsetWidth && prev.h === el.offsetHeight ? prev : { w: el.offsetWidth, h: el.offsetHeight }));
  });
  const { w, h } = own ?? { w: 268, h: 220 };
  const gap = pinned ? 8 : 16;
  const right = near.x + near.w + gap;
  const left = right + w <= within.w - 4 ? right : near.x - gap - w >= 4 ? near.x - gap - w : Math.max(4, Math.min(within.w - w - 4, near.x + near.w / 2 - w / 2));
  const top = Math.max(4, Math.min(within.h - h - 4, pinned ? near.y : near.y + gap));
  return (
    <div
      ref={ref}
      data-testid="heatmap-card"
      data-symbol={tile.id}
      data-pinned={pinned}
      className={cn('absolute z-20 rounded-xl border border-edge-strong bg-panel shadow-[0_16px_40px_rgb(0_0_0/0.6)]', !pinned && 'pointer-events-none', own === null && 'invisible')}
      style={{ left, top }}
    >
      <TileCard tile={tile} onOpen={onOpen} />
    </div>
  );
}
