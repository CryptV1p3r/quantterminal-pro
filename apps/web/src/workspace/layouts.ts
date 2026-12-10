/**
 * The split-pane layout engine: the 1–16 chart grids and the resizable tracks between them.
 *
 * A layout places its panes on a grid of column and row tracks. Track sizes are fractions of
 * the workspace that sum to 1; dragging a splitter moves the boundary between two neighbouring
 * tracks and never lets a track shrink below a minimum.
 */

/** Where one pane sits: zero-based grid column and row, and how many tracks it spans. */
export interface Cell {
  col: number;
  row: number;
  colSpan: number;
  rowSpan: number;
}

/** A grid of panes. */
export interface Layout {
  id: string;
  label: string;
  cols: number;
  rows: number;
  cells: readonly Cell[];
}

/** Pane counts the workspace offers. */
export const PANE_COUNTS = [1, 2, 3, 4, 6, 8, 9, 12, 16] as const;
export type PaneCount = (typeof PANE_COUNTS)[number];

/** The most panes a layout has. */
export const MAX_PANES = 16;

function grid(id: string, label: string, cols: number, rows: number): Layout {
  const cells: Cell[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) cells.push({ col, row, colSpan: 1, rowSpan: 1 });
  }
  return { id, label, cols, rows, cells };
}

/** Every layout, grouped by pane count in {@link PANE_COUNTS} order. */
export const LAYOUTS: readonly Layout[] = [
  grid('1', 'Single chart', 1, 1),
  grid('2v', '2 side by side', 2, 1),
  grid('2h', '2 stacked', 1, 2),
  grid('3v', '3 columns', 3, 1),
  grid('3h', '3 rows', 1, 3),
  {
    id: '3l',
    label: '1 large + 2 stacked',
    cols: 2,
    rows: 2,
    cells: [
      { col: 0, row: 0, colSpan: 1, rowSpan: 2 },
      { col: 1, row: 0, colSpan: 1, rowSpan: 1 },
      { col: 1, row: 1, colSpan: 1, rowSpan: 1 },
    ],
  },
  grid('4', '2 × 2', 2, 2),
  grid('4v', '4 columns', 4, 1),
  {
    id: '4l',
    label: '1 large + 3 below',
    cols: 3,
    rows: 2,
    cells: [
      { col: 0, row: 0, colSpan: 3, rowSpan: 1 },
      { col: 0, row: 1, colSpan: 1, rowSpan: 1 },
      { col: 1, row: 1, colSpan: 1, rowSpan: 1 },
      { col: 2, row: 1, colSpan: 1, rowSpan: 1 },
    ],
  },
  grid('6', '3 × 2', 3, 2),
  grid('6h', '2 × 3', 2, 3),
  grid('8', '4 × 2', 4, 2),
  grid('8h', '2 × 4', 2, 4),
  grid('9', '3 × 3', 3, 3),
  grid('12', '4 × 3', 4, 3),
  grid('12h', '3 × 4', 3, 4),
  grid('16', '4 × 4', 4, 4),
];

const BY_ID = new Map(LAYOUTS.map((layout) => [layout.id, layout]));

/** A layout by id; throws on an unknown id. */
export function layoutById(id: string): Layout {
  const layout = BY_ID.get(id);
  if (layout === undefined) throw new RangeError(`unknown layout ${id}`);
  return layout;
}

/** The default layout for a pane count. */
export function layoutForCount(count: PaneCount): Layout {
  const layout = LAYOUTS.find((l) => l.cells.length === count);
  if (layout === undefined) throw new RangeError(`no layout with ${count} panes`);
  return layout;
}

/** Equal track fractions. */
export function evenTracks(count: number): number[] {
  return Array.from({ length: count }, () => 1 / count);
}

/** Smallest track, as a fraction of the workspace. */
export const MIN_TRACK = 0.08;

/**
 * Moves the boundary after track `index` by `delta` (a fraction of the workspace, positive to
 * the right or down). The two tracks beside it keep their combined size and neither goes below
 * `min`; the other tracks are unchanged.
 */
export function resizeTracks(tracks: readonly number[], index: number, delta: number, min = MIN_TRACK): number[] {
  const a = tracks[index];
  const b = tracks[index + 1];
  if (a === undefined || b === undefined) throw new RangeError(`no boundary after track ${index}`);
  const pair = a + b;
  const lo = Math.min(min, pair / 2);
  const next = Math.min(Math.max(a + delta, lo), pair - lo);
  const out = [...tracks];
  out[index] = next;
  out[index + 1] = pair - next;
  return out;
}

/** CSS `grid-template-*` value for track fractions. */
export function template(tracks: readonly number[]): string {
  return tracks.map((f) => `minmax(0, ${f.toFixed(6)}fr)`).join(' ');
}

/** Pixel offsets of the boundaries between tracks (for splitter handles). */
export function boundaries(tracks: readonly number[], size: number): number[] {
  const out: number[] = [];
  let at = 0;
  for (let i = 0; i < tracks.length - 1; i += 1) {
    at += (tracks[i] ?? 0) * size;
    out.push(at);
  }
  return out;
}

/**
 * Where the boundary after track `index` of `axis` really separates panes: runs of tracks on the
 * other axis, `[from, to)`, leaving out tracks where one pane spans across the boundary.
 */
export function splitterSegments(layout: Layout, axis: 'cols' | 'rows', index: number): [number, number][] {
  const across = axis === 'cols' ? layout.rows : layout.cols;
  const spanned = (t: number) =>
    layout.cells.some((c) => {
      const [start, span, otherStart, otherSpan] =
        axis === 'cols' ? [c.col, c.colSpan, c.row, c.rowSpan] : [c.row, c.rowSpan, c.col, c.colSpan];
      return start <= index && start + span > index + 1 && otherStart <= t && otherStart + otherSpan > t;
    });
  const out: [number, number][] = [];
  for (let t = 0; t < across; t += 1) {
    if (spanned(t)) continue;
    const last = out[out.length - 1];
    if (last !== undefined && last[1] === t) last[1] = t + 1;
    else out.push([t, t + 1]);
  }
  return out;
}
