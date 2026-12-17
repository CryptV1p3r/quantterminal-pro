/**
 * Squarified treemaps (Bruls, Huizing and van Wijk, 2000): tiles whose areas are proportional
 * to their weights, laid out in rows along the shorter side so tiles stay close to square.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Tile<T> {
  item: T;
  rect: Rect;
}

export interface WeightedItem<T> {
  item: T;
  weight: number;
}

/** Worst aspect ratio of a row of `areas` laid along a side of length `side`. */
export function worstRatio(areas: readonly number[], side: number): number {
  if (areas.length === 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  let max = 0;
  let min = Number.POSITIVE_INFINITY;
  for (const a of areas) {
    sum += a;
    if (a > max) max = a;
    if (a < min) min = a;
  }
  const side2 = side * side;
  const sum2 = sum * sum;
  return Math.max((side2 * max) / sum2, sum2 / (side2 * min));
}

/** Places one row of tiles along the shorter side of `rect`; returns the space left. */
function placeRow<T>(row: readonly { item: T; area: number }[], rect: Rect, out: Tile<T>[]): Rect {
  const sum = row.reduce((s, r) => s + r.area, 0);
  if (rect.w >= rect.h) {
    // A column on the left, tiles stacked top to bottom.
    const width = rect.h > 0 ? sum / rect.h : 0;
    let y = rect.y;
    row.forEach((r, i) => {
      const h = i === row.length - 1 ? rect.y + rect.h - y : width > 0 ? r.area / width : 0;
      out.push({ item: r.item, rect: { x: rect.x, y, w: width, h } });
      y += h;
    });
    return { x: rect.x + width, y: rect.y, w: Math.max(0, rect.w - width), h: rect.h };
  }
  // A row along the top, tiles left to right.
  const height = rect.w > 0 ? sum / rect.w : 0;
  let x = rect.x;
  row.forEach((r, i) => {
    const w = i === row.length - 1 ? rect.x + rect.w - x : height > 0 ? r.area / height : 0;
    out.push({ item: r.item, rect: { x, y: rect.y, w, h: height } });
    x += w;
  });
  return { x: rect.x, y: rect.y + height, w: rect.w, h: Math.max(0, rect.h - height) };
}

/** Lays `items` out in `rect`, largest first. Items without a positive finite weight are left out. */
export function squarify<T>(items: readonly WeightedItem<T>[], rect: Rect): Tile<T>[] {
  const kept = items.filter((i) => Number.isFinite(i.weight) && i.weight > 0).sort((a, b) => b.weight - a.weight);
  const total = kept.reduce((s, i) => s + i.weight, 0);
  const out: Tile<T>[] = [];
  if (kept.length === 0 || rect.w <= 0 || rect.h <= 0) return out;
  const scale = (rect.w * rect.h) / total;
  const queue = kept.map((i) => ({ item: i.item, area: i.weight * scale }));
  let free = rect;
  let row: { item: T; area: number }[] = [];
  for (const next of queue) {
    const side = Math.min(free.w, free.h);
    const areas = row.map((r) => r.area);
    if (row.length === 0 || worstRatio([...areas, next.area], side) <= worstRatio(areas, side)) {
      row.push(next);
    } else {
      free = placeRow(row, free, out);
      row = [next];
    }
  }
  placeRow(row, free, out);
  return out;
}

export interface Group<T> {
  label: string;
  items: readonly WeightedItem<T>[];
}

export interface GroupTile<T> {
  label: string;
  weight: number;
  rect: Rect;
  /** The group's tiles, inside `rect` below a header of `headerHeight`. */
  tiles: Tile<T>[];
}

/**
 * Two-level treemap: groups (sectors) sized by their total weight, then each group's items in
 * the group's rectangle under a header strip (left out when the group is too small for it).
 */
export function groupedTreemap<T>(groups: readonly Group<T>[], rect: Rect, headerHeight = 16, gap = 1): GroupTile<T>[] {
  const totals = groups.map((g) => ({
    item: g,
    weight: g.items.reduce((s, i) => s + (Number.isFinite(i.weight) && i.weight > 0 ? i.weight : 0), 0),
  }));
  return squarify(totals, rect).map(({ item: group, rect: r }) => {
    const header = r.h > headerHeight * 3 && r.w > 40 ? headerHeight : 0;
    const inner = {
      x: r.x + gap,
      y: r.y + header + gap,
      w: Math.max(0, r.w - 2 * gap),
      h: Math.max(0, r.h - header - 2 * gap),
    };
    return {
      label: group.label,
      weight: group.items.reduce((s, i) => s + (i.weight > 0 ? i.weight : 0), 0),
      rect: r,
      tiles: squarify(group.items, inner),
    };
  });
}
