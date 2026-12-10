import { describe, expect, it } from 'vitest';

import { LAYOUTS, MAX_PANES, PANE_COUNTS, boundaries, evenTracks, layoutById, layoutForCount, resizeTracks, splitterSegments, template } from './layouts.ts';

describe('layouts', () => {
  it('offers every pane count with cells that tile the grid exactly', () => {
    for (const count of PANE_COUNTS) expect(layoutForCount(count).cells).toHaveLength(count);
    for (const layout of LAYOUTS) {
      expect(layout.cells.length).toBeLessThanOrEqual(MAX_PANES);
      const covered = new Map<string, number>();
      for (const cell of layout.cells) {
        for (let r = cell.row; r < cell.row + cell.rowSpan; r += 1) {
          for (let c = cell.col; c < cell.col + cell.colSpan; c += 1) {
            expect(c).toBeLessThan(layout.cols);
            expect(r).toBeLessThan(layout.rows);
            covered.set(`${c},${r}`, (covered.get(`${c},${r}`) ?? 0) + 1);
          }
        }
      }
      expect(covered.size).toBe(layout.cols * layout.rows);
      expect([...covered.values()].every((n) => n === 1)).toBe(true);
    }
    expect(layoutById('3l').cells[0]).toEqual({ col: 0, row: 0, colSpan: 1, rowSpan: 2 });
    expect(() => layoutById('5')).toThrow(/unknown layout/);
  });

  it('resizes neighbouring tracks and clamps at the minimum', () => {
    const even = evenTracks(4);
    const moved = resizeTracks(even, 1, 0.1);
    expect(moved[0]).toBeCloseTo(0.25);
    expect(moved[1]).toBeCloseTo(0.35);
    expect(moved[2]).toBeCloseTo(0.15);
    expect(moved[3]).toBeCloseTo(0.25);
    expect(moved.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    const clamped = resizeTracks(even, 0, -1, 0.08);
    expect(clamped[0]).toBeCloseTo(0.08);
    expect(clamped[1]).toBeCloseTo(0.42);
    expect(resizeTracks([0.5, 0.5], 0, 1, 0.08)[1]).toBeCloseTo(0.08);
    expect(() => resizeTracks(even, 3, 0.1)).toThrow();
  });

  it('renders grid templates and splitter offsets', () => {
    expect(template([0.25, 0.75])).toBe('minmax(0, 0.250000fr) minmax(0, 0.750000fr)');
    expect(boundaries([0.25, 0.25, 0.5], 800)).toEqual([200, 400]);
  });
});

describe('splitter segments', () => {
  it('skips the parts of a boundary that a spanning pane covers', () => {
    expect(splitterSegments(layoutById('4'), 'cols', 0)).toEqual([[0, 2]]);
    expect(splitterSegments(layoutById('3l'), 'rows', 0)).toEqual([[1, 2]]);
    expect(splitterSegments(layoutById('3l'), 'cols', 0)).toEqual([[0, 2]]);
    expect(splitterSegments(layoutById('4l'), 'cols', 1)).toEqual([[1, 2]]);
    expect(splitterSegments(layoutById('4l'), 'rows', 0)).toEqual([[0, 3]]);
  });
});
