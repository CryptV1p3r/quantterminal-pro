import { describe, expect, it } from 'vitest';

import { groupedTreemap, squarify, worstRatio, type Rect } from './treemap.ts';

const area = (r: Rect) => r.w * r.h;
const overlap = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

describe('squarify', () => {
  const rect = { x: 10, y: 20, w: 600, h: 400 };
  // The example of Bruls et al.: weights 6, 6, 4, 3, 2, 2, 1 in a 6 x 4 rectangle.
  it('reproduces the paper example', () => {
    const tiles = squarify([6, 6, 4, 3, 2, 2, 1].map((w, i) => ({ item: i, weight: w })), { x: 0, y: 0, w: 6, h: 4 });
    const rects = tiles.map((t) => [t.item, +t.rect.x.toFixed(6), +t.rect.y.toFixed(6), +t.rect.w.toFixed(6), +t.rect.h.toFixed(6)]);
    expect(rects.slice(0, 2)).toEqual([
      [0, 0, 0, 3, 2],
      [1, 0, 2, 3, 2],
    ]);
    // Then 4 and 3 share a row across the top of the 3 x 4 space left, 7/3 high.
    expect(rects[2]).toEqual([2, 3, 0, 1.714286, 2.333333]);
    expect(rects[3]).toEqual([3, 4.714286, 0, 1.285714, 2.333333]);
    expect(tiles.reduce((s, t) => s + area(t.rect), 0)).toBeCloseTo(24, 9);
  });

  it('gives each item an area proportional to its weight, inside the rectangle, without overlaps', () => {
    const weights = [50, 31, 22, 13, 13, 9, 8, 5, 3, 2, 1, 1, 0.5, 0.25];
    const total = weights.reduce((a, b) => a + b, 0);
    const tiles = squarify(weights.map((w, i) => ({ item: i, weight: w })), rect);
    expect(tiles).toHaveLength(weights.length);
    for (const t of tiles) {
      expect(area(t.rect) / area(rect)).toBeCloseTo((weights[t.item] ?? 0) / total, 9);
      expect(t.rect.x).toBeGreaterThanOrEqual(rect.x - 1e-9);
      expect(t.rect.y).toBeGreaterThanOrEqual(rect.y - 1e-9);
      expect(t.rect.x + t.rect.w).toBeLessThanOrEqual(rect.x + rect.w + 1e-9);
      expect(t.rect.y + t.rect.h).toBeLessThanOrEqual(rect.y + rect.h + 1e-9);
    }
    for (let i = 0; i < tiles.length; i += 1) {
      for (let j = i + 1; j < tiles.length; j += 1) {
        expect(overlap(tiles[i]!.rect, tiles[j]!.rect)).toBeLessThan(1e-6);
      }
    }
  });

  it('keeps equal weights square', () => {
    const tiles = squarify(Array.from({ length: 16 }, (_, i) => ({ item: i, weight: 1 })), { x: 0, y: 0, w: 400, h: 400 });
    for (const t of tiles) expect(Math.max(t.rect.w / t.rect.h, t.rect.h / t.rect.w)).toBeLessThan(1.6);
  });

  it('drops non-positive and non-finite weights, and handles empty input', () => {
    expect(squarify([{ item: 'a', weight: 0 }, { item: 'b', weight: -1 }, { item: 'c', weight: Number.NaN }], rect)).toEqual([]);
    expect(squarify([{ item: 'a', weight: 2 }], rect)).toEqual([{ item: 'a', rect }]);
    expect(squarify([{ item: 'a', weight: 2 }], { ...rect, w: 0 })).toEqual([]);
  });

  it('scores rows by their worst aspect ratio', () => {
    expect(worstRatio([4], 2)).toBe(1);
    expect(worstRatio([6, 6], 4)).toBeCloseTo(1.5, 12);
    expect(worstRatio([6], 4)).toBeCloseTo(8 / 3, 12);
    expect(worstRatio([], 4)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('groupedTreemap', () => {
  it('sizes groups by total weight and nests their items below a header', () => {
    const groups = groupedTreemap(
      [
        { label: 'Tech', items: [{ item: 'NVDA', weight: 7 }, { item: 'MSFT', weight: 6 }] },
        { label: 'Financials', items: [{ item: 'JPM', weight: 2 }] },
        { label: 'Empty', items: [] },
      ],
      { x: 0, y: 0, w: 800, h: 500 },
      16,
      1,
    );
    expect(groups.map((g) => [g.label, g.weight])).toEqual([
      ['Tech', 13],
      ['Financials', 2],
    ]);
    const tech = groups[0]!;
    expect(area(tech.rect) / (800 * 500)).toBeCloseTo(13 / 15, 9);
    for (const t of tech.tiles) {
      expect(t.rect.y).toBeGreaterThanOrEqual(tech.rect.y + 16);
      expect(t.rect.x + t.rect.w).toBeLessThanOrEqual(tech.rect.x + tech.rect.w);
    }
  });
});
