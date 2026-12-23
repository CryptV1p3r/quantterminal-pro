import { describe, expect, it } from 'vitest';

import { cameraOn, clampCamera, groupOnScreen, HEADER_HEIGHT, hitTest, layoutMap, MAX_ZOOM, neighbour, tileOnScreen, WHOLE, zoomAt } from './layout.ts';
import type { Tile } from './model.ts';

const tile = (id: string, size: number, group = '', value: number | null = 0.01): Tile =>
  ({ id, label: id, name: id, group, size, value, price: null, change: {}, cap: null, volume: null, interest: null, funding: null, weight: null, closedAt: null, image: null, instrument: null });

const W = 1_200;
const H = 700;
const tiles = [tile('NVDA', 40, 'Tech'), tile('AAPL', 30, 'Tech', -0.02), tile('MSFT', 20, 'Tech'), tile('JPM', 12, 'Financials'), tile('V', 8, 'Financials'), tile('TINY', 0.2, 'Rest')];
const groups = layoutMap(tiles, W, H);
const onScreen = (camera = WHOLE) => groups.flatMap((g) => g.tiles.map((t) => ({ id: t.tile.id, rect: tileOnScreen(t.at, groupOnScreen(g, camera).inner) })));

describe('layoutMap', () => {
  it('names groups that have room for a name and gives each its average', () => {
    expect(groups.map((g) => [g.label, g.header])).toEqual([
      ['Tech', HEADER_HEIGHT],
      ['Financials', HEADER_HEIGHT],
      ['Rest', 0],
    ]);
    expect(groups[0]?.average).toBeCloseTo((40 * 0.01 - 30 * 0.02 + 20 * 0.01) / 90, 12);
  });

  it('fills the space to its edges without tiles over each other', () => {
    const all = onScreen();
    expect(Math.min(...all.map((t) => t.rect.x))).toBe(0);
    for (const { rect } of all) {
      expect(rect.x + rect.w).toBeLessThanOrEqual(W);
      expect(rect.y + rect.h).toBeLessThanOrEqual(H);
    }
    for (const [i, a] of all.entries()) {
      for (const b of all.slice(i + 1)) {
        const apart = a.rect.x + a.rect.w <= b.rect.x || b.rect.x + b.rect.w <= a.rect.x || a.rect.y + a.rect.h <= b.rect.y || b.rect.y + b.rect.h <= a.rect.y;
        expect(apart, `${a.id} and ${b.id}`).toBe(true);
      }
    }
  });

  it('gives a map without groups no headers', () => {
    expect(layoutMap([tile('BTC', 2), tile('ETH', 1)], W, H).map((g) => g.header)).toEqual([0]);
    expect(layoutMap([], W, H)).toEqual([]);
  });
});

describe('hitTest', () => {
  it('finds the tile or the group name under the pointer at any zoom', () => {
    for (const camera of [WHOLE, zoomAt(WHOLE, 3, 400, 300, W, H)]) {
      for (const { id, rect } of onScreen(camera)) {
        const hit = hitTest(groups, camera, rect.x + rect.w / 2, rect.y + rect.h / 2);
        expect(hit?.kind === 'tile' ? hit.tile.id : hit).toBe(id);
      }
    }
    const { header } = groupOnScreen(groups[1]!, WHOLE);
    expect(hitTest(groups, WHOLE, header.x + 5, header.y + 5)).toEqual({ kind: 'header', group: 'Financials' });
    expect(hitTest(groups, WHOLE, W + 50, 5)).toBeNull();
  });
});

describe('camera', () => {
  it('keeps the point under the pointer in place while zooming', () => {
    const camera = zoomAt(WHOLE, 2, 300, 200, W, H);
    expect(camera).toEqual({ k: 2, x: -300, y: -200 });
    expect(zoomAt(camera, 0.5, 300, 200, W, H)).toEqual(WHOLE);
  });

  it('never leaves the map or its zoom limits', () => {
    expect(clampCamera({ k: 0.3, x: 80, y: -90 }, W, H)).toEqual(WHOLE);
    expect(clampCamera({ k: 2, x: -9_999, y: 50 }, W, H)).toEqual({ k: 2, x: -W, y: 0 });
    expect(zoomAt(WHOLE, 1_000, 0, 0, W, H).k).toBe(MAX_ZOOM);
  });

  it('brings a small tile into view, large enough to read', () => {
    const camera = cameraOn(groups, 'V', W, H);
    expect(camera).not.toBeNull();
    const rect = onScreen(camera!).find((t) => t.id === 'V')!.rect;
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.w).toBeLessThanOrEqual(W);
    expect(rect.w).toBeGreaterThanOrEqual(150);
    expect(cameraOn(groups, 'gone', W, H)).toBeNull();
  });
});

describe('neighbour', () => {
  it('moves over the map with the arrow keys', () => {
    const four = layoutMap([tile('a', 1), tile('b', 1), tile('c', 1), tile('d', 1)], 400, 400);
    const at = new Map(four[0]!.tiles.map((t) => [`${t.at.x > 0.4 ? 1 : 0}${t.at.y > 0.4 ? 1 : 0}`, t.tile.id]));
    expect(neighbour(four, at.get('00')!, 'right')?.id).toBe(at.get('10'));
    expect(neighbour(four, at.get('10')!, 'down')?.id).toBe(at.get('11'));
    expect(neighbour(four, at.get('11')!, 'left')?.id).toBe(at.get('01'));
    expect(neighbour(four, at.get('01')!, 'up')?.id).toBe(at.get('00'));
    expect(neighbour(four, at.get('00')!, 'up')).toBeNull();
    // With nothing picked, the first arrow key picks the largest tile.
    expect(neighbour(groups, null, 'right')?.id).toBe('NVDA');
  });
});
