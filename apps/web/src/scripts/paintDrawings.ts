/** Paints what a script draws: lines, the space between two of them, polylines, boxes, labels and tables. */

import type { ScriptBox, ScriptCell, ScriptDrawings, ScriptLabel, ScriptLine, ScriptPolyline, ScriptTable } from '@quantterminal/quant-wasm';
import { scriptColor } from '@quantterminal/quant-wasm';

import type { Dash } from '../indicators/looks.ts';
import { LABEL_TYPE, bubbleBox, clipLine, dashes, paintBubble, paintMark, polygon, seen, setText, snap, snapLine, writeText, type Block, type Box, type Frame, type Pointer, type Stretch } from './canvas.ts';
import { css, onPrice, type ScriptScene, type SizeName } from './scene.ts';

/** A place that explains itself when the pointer rests on it. */
export interface Tip extends Box {
  text: string;
}

const rgba = (color: string | null): number => (color === null ? 0 : scriptColor(color));
/** Type of boxes and tables, which write larger than labels do. */
const BLOCK_TYPE: Record<SizeName, number> = { auto: 14, tiny: 9, small: 11, normal: 14, large: 20, huge: 36 };
const typeSize = (size: SizeName | number, sizes: Record<SizeName, number>): number => (typeof size === 'number' ? Math.min(Math.max(size, 1), 200) : sizes[size]);

type Placed = Pick<ScriptLine, 'xloc'>;
/** Pixel of a drawing's own x: a bar, or a time. */
const place = (f: Frame, { xloc }: Placed, x: number | null): number => (x === null ? Number.NaN : f.x(xloc === 'bar_time' ? f.barAt(x) : x));
const level = (f: Frame, y: number | null): number => (y === null ? Number.NaN : f.y(y));

/** The part of a line on screen. */
function stretchOf(f: Frame, line: ScriptLine, pad: number): Stretch | null {
  const extend = { start: line.extend === 'left' || line.extend === 'both', end: line.extend === 'right' || line.extend === 'both' };
  return clipLine(place(f, line, line.x1), level(f, line.y1), place(f, line, line.x2), level(f, line.y2), extend, f.width, f.height, pad);
}

function arrowHead(f: Frame, x: number, y: number, angle: number, width: number): void {
  const size = 6 + width * 2;
  f.ctx.beginPath();
  polygon(f.ctx, [[x, y], ...[-1, 1].map((side): [number, number] => [x - size * Math.cos(angle + side * 0.45), y - size * Math.sin(angle + side * 0.45)])]);
  f.ctx.fill();
}

const dashOf = (style: ScriptLine['style']): Dash => (style === 'dashed' || style === 'dotted' ? style : 'solid');

function paintLine(f: Frame, line: ScriptLine): void {
  const color = rgba(line.color);
  if (!seen(color)) return;
  const at = stretchOf(f, line, 20 + line.width * 3);
  if (at === null) return;
  const { ctx } = f;
  let { x1, y1, x2, y2 } = at;
  if (y1 === y2) y1 = y2 = snapLine(y1, line.width, f.ratio);
  if (x1 === x2) x1 = x2 = snapLine(x1, line.width, f.ratio);
  const dash = dashOf(line.style);
  ctx.strokeStyle = ctx.fillStyle = css(color);
  ctx.lineWidth = line.width;
  ctx.setLineDash(dashes(dash, line.width));
  // The dashes stay where they are on the line when its start leaves the screen.
  ctx.lineDashOffset = dash === 'solid' ? 0 : at.skipped;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineDashOffset = 0;
  const angle = Math.atan2(y2 - y1, x2 - x1);
  if (line.style === 'arrow_right' || line.style === 'arrow_both') arrowHead(f, x2, y2, angle, line.width);
  if (line.style === 'arrow_left' || line.style === 'arrow_both') arrowHead(f, x1, y1, angle + Math.PI, line.width);
}

/** A line's two ends with its extensions, for the space beside it. */
function ends(f: Frame, line: ScriptLine): [[number, number], [number, number]] | null {
  const [x1, y1, x2, y2] = [place(f, line, line.x1), level(f, line.y1), place(f, line, line.x2), level(f, line.y2)];
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  const reach = (from: [number, number], to: [number, number], on: boolean): [number, number] => {
    const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
    const length = Math.hypot(dx, dy);
    if (!on || length === 0) return to;
    // Far enough to leave the canvas wherever the line starts.
    const far = (Math.abs(from[0]) + Math.abs(from[1]) + f.width + f.height) * 2;
    return [to[0] + (dx / length) * far, to[1] + (dy / length) * far];
  };
  const [a, b]: [number, number][] = [[x1, y1], [x2, y2]];
  if (a === undefined || b === undefined) return null;
  return [reach(b, a, line.extend === 'left' || line.extend === 'both'), reach(a, b, line.extend === 'right' || line.extend === 'both')];
}

function paintLinefill(f: Frame, one: ScriptLine, two: ScriptLine, color: number): void {
  if (!seen(color)) return;
  const [a, b] = [ends(f, one), ends(f, two)];
  if (a === null || b === null) return;
  f.ctx.fillStyle = css(color);
  f.ctx.beginPath();
  polygon(f.ctx, [a[0], a[1], b[1], b[0]]);
  f.ctx.fill();
}

function paintPolyline(f: Frame, shape: ScriptPolyline): void {
  const points: [number, number][] = [];
  for (let i = 0; i + 1 < shape.points.length; i += 2) {
    const [x, y] = [place(f, shape, shape.points[i] ?? null), level(f, shape.points[i + 1] ?? null)];
    if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
  }
  if (points.length < 2) return;
  const xs = points.map(([x]) => x);
  if (Math.max(...xs) < -20 || Math.min(...xs) > f.width + 20) return;
  const { ctx } = f;
  const at = (i: number): [number, number] => {
    const n = points.length;
    return points[shape.closed ? (i + n) % n : Math.min(Math.max(i, 0), n - 1)] ?? [0, 0];
  };
  ctx.beginPath();
  ctx.moveTo(...at(0));
  const pieces = shape.closed ? points.length : points.length - 1;
  for (let i = 0; i < pieces; i += 1) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    // A curve through the points, each piece leaning on the points around it.
    if (shape.curved) ctx.bezierCurveTo(p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6, p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6, p2[0], p2[1]);
    else ctx.lineTo(...p2);
  }
  if (shape.closed) ctx.closePath();
  const [fill, stroke] = [rgba(shape.fill_color), rgba(shape.line_color)];
  if (seen(fill)) {
    ctx.fillStyle = css(fill);
    ctx.fill();
  }
  if (!seen(stroke)) return;
  ctx.strokeStyle = ctx.fillStyle = css(stroke);
  ctx.lineWidth = shape.line_width;
  ctx.lineJoin = 'round';
  ctx.setLineDash(dashes(dashOf(shape.line_style), shape.line_width));
  ctx.stroke();
  ctx.setLineDash([]);
  if (shape.closed) return;
  const lean = (from: [number, number], to: [number, number]) => Math.atan2(to[1] - from[1], to[0] - from[0]);
  const n = points.length;
  if (shape.line_style === 'arrow_right' || shape.line_style === 'arrow_both') arrowHead(f, ...at(n - 1), lean(at(n - 2), at(n - 1)), shape.line_width);
  if (shape.line_style === 'arrow_left' || shape.line_style === 'arrow_both') arrowHead(f, ...at(0), lean(at(1), at(0)), shape.line_width);
}

/** The largest type in which `text` fits a box, within reason. */
function fitted(text: string, width: number, height: number, wrap: boolean, mono: boolean, format: number): number {
  for (let size = Math.min(24, Math.floor(height)); size >= 6; size -= 1) {
    const block = setText(text, { size, mono, format }, wrap ? width : Number.POSITIVE_INFINITY);
    if (block.width <= width && block.height <= height) return size;
  }
  return 0;
}

function paintBox(f: Frame, box: ScriptBox): void {
  const { ctx, ratio, width: right, height: bottom } = f;
  let [x1, x2] = [place(f, box, box.left), place(f, box, box.right)];
  let [y1, y2] = [level(f, box.top), level(f, box.bottom)];
  if (![x1, x2, y1, y2].every(Number.isFinite)) return;
  [x1, x2, y1, y2] = [Math.min(x1, x2), Math.max(x1, x2), Math.min(y1, y2), Math.max(y1, y2)];
  const edge = box.border_width + 4;
  if (box.extend === 'left' || box.extend === 'both') x1 = Math.min(x1, -edge);
  if (box.extend === 'right' || box.extend === 'both') x2 = Math.max(x2, right + edge);
  if (x2 < -edge || x1 > right + edge || y2 < -edge || y1 > bottom + edge) return;
  [x1, x2, y1, y2] = [snap(x1, ratio), snap(x2, ratio), snap(y1, ratio), snap(y2, ratio)];
  const fill = rgba(box.bgcolor);
  // Only what is on screen: dashes of a box a mile wide would take a while.
  const [cx1, cx2, cy1, cy2] = [Math.max(x1, -edge), Math.min(x2, right + edge), Math.max(y1, -edge), Math.min(y2, bottom + edge)];
  if (seen(fill)) {
    ctx.fillStyle = css(fill);
    ctx.fillRect(cx1, cy1, cx2 - cx1, cy2 - cy1);
  }
  const border = rgba(box.border_color);
  if (seen(border) && box.border_width > 0) {
    ctx.strokeStyle = css(border);
    ctx.lineWidth = box.border_width;
    ctx.setLineDash(dashes(box.border_style, box.border_width));
    const on = (value: number) => snapLine(value, box.border_width, ratio);
    ctx.beginPath();
    ctx.rect(on(cx1), on(cy1), on(cx2) - on(cx1), on(cy2) - on(cy1));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  const ink = rgba(box.text_color);
  if (box.text === null || box.text === '' || !seen(ink)) return;
  const pad = 3;
  const mono = box.text_font_family === 'monospace';
  const wrap = box.text_wrap === 'auto';
  // An extended box is read where it is seen.
  const [left, room] = [box.extend === 'none' ? x1 : cx1, (box.extend === 'none' ? x2 - x1 : cx2 - cx1) - pad * 2];
  const size = box.text_size === 'auto' ? fitted(box.text, room, y2 - y1 - pad, wrap, mono, box.text_formatting) : typeSize(box.text_size, BLOCK_TYPE);
  if (size === 0) return;
  const block = setText(box.text, { size, mono, format: box.text_formatting }, wrap ? Math.max(room, size) : Number.POSITIVE_INFINITY);
  const top = box.text_valign === 'top' ? y1 + pad : box.text_valign === 'bottom' ? y2 - pad - block.height : (y1 + y2 - block.height) / 2;
  ctx.fillStyle = css(ink);
  writeText(ctx, block, left + pad, top, room, box.text_halign, f.height);
}

const POINTERS: Record<string, Pointer> = {
  label_down: 'down',
  label_up: 'up',
  label_left: 'left',
  label_right: 'right',
  label_lower_left: 'lower_left',
  label_lower_right: 'lower_right',
  label_upper_left: 'upper_left',
  label_upper_right: 'upper_right',
  label_center: 'none',
};
const LABEL_GAP = 3;

/** Paints a label and gives the box it takes, or `null` when it is off screen. */
function paintLabel(f: Frame, label: ScriptLabel): Box | null {
  const { ctx } = f;
  const x = place(f, label, label.x);
  if (!Number.isFinite(x) || x < -400 || x > f.width + 400) return null;
  let y: number;
  if (label.yloc === 'price') y = level(f, label.y);
  else {
    const prices = f.bar(Math.round(label.xloc === 'bar_time' ? f.barAt(label.x ?? Number.NaN) : (label.x ?? Number.NaN)));
    if (prices === null) return null;
    y = label.yloc === 'abovebar' ? f.y(prices.high) - LABEL_GAP : f.y(prices.low) + LABEL_GAP;
  }
  if (!Number.isFinite(y) || y < -400 || y > f.height + 400) return null;
  const [fill, ink] = [rgba(label.color), rgba(label.textcolor)];
  const text = label.text ?? '';
  const size = typeSize(label.size, LABEL_TYPE);
  const block = setText(text, { size, mono: label.text_font_family === 'monospace', format: label.text_formatting });
  const pointer = POINTERS[label.style];
  if (pointer !== undefined) {
    const [padX, padY, tip] = [size * 0.5, size * 0.25, pointer === 'none' ? 0 : Math.max(4, size * 0.4)];
    const box = bubbleBox(pointer, x, y, block.width + padX * 2, (text === '' ? size * 0.7 : block.height) + padY * 2, tip);
    if (seen(fill)) {
      ctx.fillStyle = css(fill);
      paintBubble(ctx, pointer, box, { x, y });
    }
    if (text !== '' && seen(ink)) {
      ctx.fillStyle = css(ink);
      writeText(ctx, block, box.x + padX, box.y + padY, block.width, label.textalign, f.height);
    }
    return box;
  }
  const outlined = label.style === 'text_outline';
  if (label.style === 'none' || outlined) {
    const box = { x: x - block.width / 2, y: label.yloc === 'abovebar' ? y - block.height : label.yloc === 'belowbar' ? y : y - block.height / 2, width: block.width, height: block.height };
    if (seen(ink)) {
      ctx.fillStyle = css(ink);
      writeText(ctx, block, box.x, box.y, block.width, label.textalign, f.height, outlined && seen(fill) ? css(fill) : null);
    }
    return box;
  }
  // A mark, with its text beside it on the side away from the bar.
  const mark = size * 1.15;
  const middle = label.yloc === 'abovebar' ? y - mark / 2 : label.yloc === 'belowbar' ? y + mark / 2 : y;
  if (seen(fill)) {
    ctx.fillStyle = css(fill);
    paintMark(ctx, label.style.replace('_', ''), x, middle, mark);
  }
  if (text !== '' && seen(ink)) {
    ctx.fillStyle = css(ink);
    writeText(ctx, block, x - block.width / 2, label.yloc === 'belowbar' ? middle + mark / 2 : middle - mark / 2 - block.height, block.width, label.textalign, f.height);
  }
  return { x: x - mark / 2, y: middle - mark / 2, width: mark, height: mark };
}

const CELL_PAD_X = 6;
const CELL_PAD_Y = 2;
/** Between a table and the edges of the pane. */
const TABLE_MARGIN = 8;

interface PlacedCell {
  cell: ScriptCell;
  /** Columns and rows it takes. */
  across: number;
  down: number;
}

/** Cells that are shown, with the room merged ones take. */
function cellsOf(table: ScriptTable): PlacedCell[] {
  const merges = new Map<number, readonly [number, number]>();
  // How many merged areas a cell lies in without being their first: every area adds one at its corner and takes it away past its edges.
  const wide = table.columns + 1;
  const areas = new Int32Array(wide * (table.rows + 1));
  const firsts = new Int32Array(areas.length);
  const add = (column: number, row: number, by: number) => {
    areas[row * wide + column] = (areas[row * wide + column] ?? 0) + by;
  };
  for (const [column, row, toColumn, toRow] of table.merged) {
    if (toColumn < column || toRow < row) continue;
    add(column, row, 1);
    add(toColumn + 1, row, -1);
    add(column, toRow + 1, -1);
    add(toColumn + 1, toRow + 1, 1);
    const at = row * wide + column;
    firsts[at] = (firsts[at] ?? 0) + 1;
    merges.set(at, [toColumn - column + 1, toRow - row + 1]);
  }
  for (let i = 0; i < areas.length; i += 1) {
    const [left, above, both] = [i % wide === 0 ? 0 : (areas[i - 1] ?? 0), areas[i - wide] ?? 0, i % wide === 0 ? 0 : (areas[i - wide - 1] ?? 0)];
    areas[i] = (areas[i] ?? 0) + left + above - both;
  }
  return table.cells.flatMap((cell) => {
    const at = cell.row * wide + cell.column;
    if ((areas[at] ?? 0) > (firsts[at] ?? 0)) return [];
    const [across, down] = merges.get(at) ?? [1, 1];
    return [{ cell, across, down }];
  });
}

/** A table with its texts set and its columns and rows measured, for a pane of one size. */
interface TableLayout {
  /** Size of the pane: cells may take a part of it. */
  pane: readonly [number, number];
  cells: readonly (PlacedCell & { block: Block })[];
  /** Where the columns and rows start; the last number is where the last one ends. */
  xs: readonly number[];
  ys: readonly number[];
}

/** A run's tables do not change, and the chart paints them on every move of the pointer. */
const layouts = new WeakMap<ScriptTable, TableLayout>();

function layoutOf(f: Frame, table: ScriptTable): TableLayout {
  const known = layouts.get(table);
  if (known?.pane[0] === f.width && known.pane[1] === f.height) return known;
  const columns = new Array<number>(table.columns).fill(0);
  const rows = new Array<number>(table.rows).fill(0);
  const cells = cellsOf(table).map((placed) => {
    const { cell } = placed;
    const type = { size: typeSize(cell.text_size, BLOCK_TYPE), mono: cell.text_font_family === 'monospace', format: cell.text_formatting };
    return { ...placed, block: setText(cell.text ?? '', type) };
  });
  // A merged cell widens its last column only when the others do not give it room.
  for (const { cell, across, down, block } of [...cells].sort((a, b) => a.across * a.down - b.across * b.down)) {
    const width = cell.width > 0 ? (cell.width / 100) * f.width : block.width + CELL_PAD_X * 2;
    const height = cell.height > 0 ? (cell.height / 100) * f.height : block.height + CELL_PAD_Y * 2;
    const [c, r] = [cell.column + across - 1, cell.row + down - 1];
    const had = (sizes: number[], from: number, count: number) => sizes.slice(from, from + count).reduce((sum, x) => sum + x, 0);
    columns[c] = Math.max(columns[c] ?? 0, (columns[c] ?? 0) + Math.ceil(width) - had(columns, cell.column, across));
    rows[r] = Math.max(rows[r] ?? 0, (rows[r] ?? 0) + Math.ceil(height) - had(rows, cell.row, down));
  }
  const starts = (sizes: number[]): number[] => {
    const out = [0];
    let end = 0;
    for (const size of sizes) out.push((end += size));
    return out;
  };
  const layout: TableLayout = { pane: [f.width, f.height], cells, xs: starts(columns), ys: starts(rows) };
  layouts.set(table, layout);
  return layout;
}

/** Paints a table in its place; the cells that explain themselves go to `tips`. */
function paintTable(f: Frame, table: ScriptTable, tips: Tip[]): void {
  const { ctx, ratio } = f;
  const { cells: all, xs, ys } = layoutOf(f, table);
  if (all.length === 0) return;
  const [width, height] = [xs.at(-1) ?? 0, ys.at(-1) ?? 0];
  const frame = table.frame_width;
  const [row, column] = table.position.split('_');
  const free = (size: number, room: number, side: string | undefined): number => (side === 'left' || side === 'top' ? TABLE_MARGIN + frame : side === 'right' || side === 'bottom' ? room - TABLE_MARGIN - frame - size : (room - size) / 2);
  const x = snap(free(width, f.width, column), ratio);
  const y = snap(free(height, f.height, row), ratio);
  const back = rgba(table.bgcolor);
  if (seen(back)) {
    ctx.fillStyle = css(back);
    ctx.fillRect(x, y, width, height);
  }
  // A table may be far larger than the pane: only what is on it takes time.
  const typed = all.filter(({ cell, across, down }) => {
    const [left, top, right, bottom] = [xs[cell.column] ?? 0, ys[cell.row] ?? 0, xs[cell.column + across] ?? width, ys[cell.row + down] ?? height];
    return x + right > 0 && x + left < f.width && y + bottom > 0 && y + top < f.height;
  });
  for (const { cell, across, down, block } of typed) {
    const [left, top] = [x + (xs[cell.column] ?? 0), y + (ys[cell.row] ?? 0)];
    const [w, h] = [x + (xs[cell.column + across] ?? width) - left, y + (ys[cell.row + down] ?? height) - top];
    const fill = rgba(cell.bgcolor);
    if (seen(fill)) {
      ctx.fillStyle = css(fill);
      ctx.fillRect(left, top, w, h);
    }
    const ink = rgba(cell.text_color);
    if (cell.text !== null && cell.text !== '' && seen(ink)) {
      ctx.fillStyle = css(ink);
      const at = cell.text_valign === 'top' ? top + CELL_PAD_Y : cell.text_valign === 'bottom' ? top + h - CELL_PAD_Y - block.height : top + (h - block.height) / 2;
      writeText(ctx, block, left + CELL_PAD_X, at, w - CELL_PAD_X * 2, cell.text_halign, f.height);
    }
    if (cell.tooltip !== null && cell.tooltip !== '') tips.push({ x: left, y: top, width: w, height: h, text: cell.tooltip });
  }
  const line = rgba(table.border_color);
  if (seen(line) && table.border_width > 0) {
    ctx.strokeStyle = css(line);
    ctx.lineWidth = table.border_width;
    ctx.beginPath();
    for (const { cell, across, down } of typed) {
      // Between cells only: the table's own edge is the frame's.
      const [left, top, right, bottom] = [xs[cell.column] ?? 0, ys[cell.row] ?? 0, xs[cell.column + across] ?? width, ys[cell.row + down] ?? height];
      const on = (value: number) => snapLine(value, table.border_width, ratio);
      if (right < width) {
        ctx.moveTo(on(x + right), y + top);
        ctx.lineTo(on(x + right), y + bottom);
      }
      if (bottom < height) {
        ctx.moveTo(x + left, on(y + bottom));
        ctx.lineTo(x + right, on(y + bottom));
      }
    }
    ctx.stroke();
  }
  const rim = rgba(table.frame_color);
  if (seen(rim) && frame > 0) {
    ctx.strokeStyle = css(rim);
    ctx.lineWidth = frame;
    ctx.strokeRect(x - frame / 2, y - frame / 2, width + frame, height + frame);
  }
}

/** Paints the drawings of one pane from the back to the front; the places that explain themselves go to `tips`. */
export function paintDrawings(scene: ScriptScene, price: boolean, f: Frame, tips: Tip[]): void {
  const { lines, linefills, polylines, boxes, labels }: ScriptDrawings = scene.drawings;
  const here = (drawing: { force_overlay: boolean }) => onPrice(scene, drawing) === price;
  for (const { line1, line2, color } of linefills) {
    const [one, two] = [lines[line1], lines[line2]];
    if (one !== undefined && two !== undefined && here(one)) paintLinefill(f, one, two, rgba(color));
  }
  for (const line of lines) if (here(line)) paintLine(f, line);
  for (const shape of polylines) if (here(shape)) paintPolyline(f, shape);
  for (const box of boxes) if (here(box)) paintBox(f, box);
  for (const label of labels) {
    const box = here(label) ? paintLabel(f, label) : null;
    if (box !== null && label.tooltip !== null && label.tooltip !== '') tips.push({ ...box, text: label.tooltip });
  }
}

/** Paints the tables of one pane: the newest one of each place. */
export function paintTables(scene: ScriptScene, price: boolean, f: Frame, tips: Tip[]): void {
  const shown = new Map<string, ScriptTable>();
  for (const table of scene.drawings.tables) if (onPrice(scene, table) === price && table.cells.length > 0) shown.set(table.position, table);
  for (const table of shown.values()) paintTable(f, table, tips);
}
