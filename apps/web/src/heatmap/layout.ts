/**
 * Where every tile goes. The map is laid out once for the space it has; zooming moves and scales
 * that layout, while group headers and the gaps between tiles keep their size on screen.
 */

import { squarify, type Rect } from './treemap.ts';
import { breadth, type Tile } from './model.ts';

export const HEADER_HEIGHT = 24;
/** Between groups, and between tiles. */
const GROUP_GAP = 6;
const TILE_GAP = 1;

export interface PlacedTile {
  tile: Tile;
  /** In its group's inner space, from 0 to 1 on both axes, so it can follow any zoom. */
  at: Rect;
}

export interface PlacedGroup {
  label: string;
  /** Change of the whole group, weighted by size. */
  average: number | null;
  /** On the map at zoom 1, gap included. */
  rect: Rect;
  /** Height of its header on screen; 0 for a map without groups and for groups too small to name. */
  header: number;
  tiles: PlacedTile[];
}

/** How the map is seen: `screen = map × k + (x, y)`. */
export interface Camera {
  k: number;
  x: number;
  y: number;
}

export const WHOLE: Camera = { k: 1, x: 0, y: 0 };
export const MAX_ZOOM = 12;

export function layoutMap(tiles: readonly Tile[], width: number, height: number): PlacedGroup[] {
  const groups = new Map<string, Tile[]>();
  for (const tile of tiles) {
    const list = groups.get(tile.group);
    if (list === undefined) groups.set(tile.group, [tile]);
    else list.push(tile);
  }
  const weighted = [...groups].map(([label, list]) => ({ item: { label, list }, weight: list.reduce((sum, t) => sum + t.size, 0) }));
  // The gap right of and below each group: the map ends flush with its last ones.
  const area = { x: 0, y: 0, w: width + GROUP_GAP, h: height + GROUP_GAP };
  return squarify(weighted, area).map(({ item: { label, list }, rect }) => {
    const header = label !== '' && rect.w > 46 && rect.h > HEADER_HEIGHT * 2 ? HEADER_HEIGHT : 0;
    const w = Math.max(1, rect.w - GROUP_GAP);
    const h = Math.max(1, rect.h - GROUP_GAP - header);
    return {
      label,
      average: breadth(list).average,
      rect,
      header,
      tiles: squarify(list.map((tile) => ({ item: tile, weight: tile.size })), { x: 0, y: 0, w, h }).map(({ item, rect: r }) => ({ tile: item, at: { x: r.x / w, y: r.y / h, w: r.w / w, h: r.h / h } })),
    };
  });
}

/** A group on screen: its header's box, and the box its tiles share. */
export function groupOnScreen(group: PlacedGroup, camera: Camera): { header: Rect; inner: Rect } {
  const x = group.rect.x * camera.k + camera.x;
  const y = group.rect.y * camera.k + camera.y;
  const w = group.rect.w * camera.k - GROUP_GAP;
  const h = group.rect.h * camera.k - GROUP_GAP;
  return { header: { x, y, w, h: group.header }, inner: { x, y: y + group.header, w, h: h - group.header } };
}

/** A tile on screen, in whole pixels so that edges stay sharp. */
export function tileOnScreen(at: Rect, inner: Rect): Rect {
  const x = Math.round(inner.x + at.x * inner.w);
  const y = Math.round(inner.y + at.y * inner.h);
  const right = Math.round(inner.x + (at.x + at.w) * inner.w);
  const bottom = Math.round(inner.y + (at.y + at.h) * inner.h);
  return { x, y, w: Math.max(1, right - x - TILE_GAP), h: Math.max(1, bottom - y - TILE_GAP) };
}

const inside = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

export type Hit = { kind: 'tile'; tile: Tile; rect: Rect } | { kind: 'header'; group: string } | null;

export function hitTest(groups: readonly PlacedGroup[], camera: Camera, x: number, y: number): Hit {
  for (const group of groups) {
    const { header, inner } = groupOnScreen(group, camera);
    if (header.h > 0 && inside(header, x, y)) return { kind: 'header', group: group.label };
    if (!inside(inner, x, y)) continue;
    for (const { tile, at } of group.tiles) {
      const rect = tileOnScreen(at, inner);
      // The hairline after a tile belongs to it.
      if (inside({ ...rect, w: rect.w + TILE_GAP, h: rect.h + TILE_GAP }, x, y)) return { kind: 'tile', tile, rect };
    }
  }
  return null;
}

/** `camera` kept within bounds: never smaller than the space, never scrolled past an edge. */
export function clampCamera({ k: wanted, x, y }: Camera, width: number, height: number): Camera {
  const k = Math.min(MAX_ZOOM, Math.max(1, wanted));
  return { k, x: Math.min(0, Math.max(width * (1 - k), x)), y: Math.min(0, Math.max(height * (1 - k), y)) };
}

/** Zooms by `factor` with the point under `(px, py)` staying where it is. */
export function zoomAt(camera: Camera, factor: number, px: number, py: number, width: number, height: number): Camera {
  const k = Math.min(MAX_ZOOM, Math.max(1, camera.k * factor));
  const ratio = k / camera.k;
  return clampCamera({ k, x: px - (px - camera.x) * ratio, y: py - (py - camera.y) * ratio }, width, height);
}

/** The camera that shows the tile `id` large enough to read, in the middle; `null` if it is not on the map. */
export function cameraOn(groups: readonly PlacedGroup[], id: string, width: number, height: number): Camera | null {
  for (const group of groups) {
    const found = group.tiles.find((t) => t.tile.id === id);
    if (found === undefined) continue;
    const { inner } = groupOnScreen(group, WHOLE);
    const w = Math.max(1, found.at.w * inner.w);
    const h = Math.max(1, found.at.h * inner.h);
    const k = Math.min(MAX_ZOOM, Math.max(1, Math.min(180 / w, 130 / h)));
    // Zoom first, then see where the tile went: headers do not grow with the map.
    const zoomed = groupOnScreen(group, { k, x: 0, y: 0 }).inner;
    const cx = zoomed.x + (found.at.x + found.at.w / 2) * zoomed.w;
    const cy = zoomed.y + (found.at.y + found.at.h / 2) * zoomed.h;
    return clampCamera({ k, x: width / 2 - cx, y: height / 2 - cy }, width, height);
  }
  return null;
}

export type Direction = 'left' | 'right' | 'up' | 'down';

/** The tile next to `id` in a direction, for the arrow keys: the nearest one whose middle lies that way. */
export function neighbour(groups: readonly PlacedGroup[], id: string | null, direction: Direction): Tile | null {
  const placed = groups.flatMap((g) => {
    const { inner } = groupOnScreen(g, WHOLE);
    return g.tiles.map(({ tile, at }) => ({ tile, x: inner.x + (at.x + at.w / 2) * inner.w, y: inner.y + (at.y + at.h / 2) * inner.h }));
  });
  const from = placed.find((p) => p.tile.id === id);
  if (from === undefined) return placed[0]?.tile ?? null;
  const horizontal = direction === 'left' || direction === 'right';
  const sign = direction === 'right' || direction === 'down' ? 1 : -1;
  let best: { tile: Tile; cost: number } | null = null;
  for (const p of placed) {
    const ahead = (horizontal ? p.x - from.x : p.y - from.y) * sign;
    const aside = Math.abs(horizontal ? p.y - from.y : p.x - from.x);
    if (ahead <= 1 || aside > ahead * 2) continue;
    const cost = ahead + aside * 2;
    if (best === null || cost < best.cost) best = { tile: p.tile, cost };
  }
  return best?.tile ?? null;
}
