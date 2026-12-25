/** What the painters of a script's plots and drawings share: the frame they paint in, type, dashes and marks. */

import { createTextWidthCache } from '@tradingview/lwc-toolkit/text/measure';

import type { Dash } from '../indicators/looks.ts';
import { CANVAS_MONO, CANVAS_SANS } from '../ui/palette.ts';
import type { SizeName } from './scene.ts';

export type Ctx = CanvasRenderingContext2D;

/** Prices of a bar as the chart draws it. */
export interface FrameBar {
  open: number;
  high: number;
  low: number;
  close: number;
}

/** One paint: where the bars and prices of a scene are on the canvas, in CSS pixels. */
export interface Frame {
  ctx: Ctx;
  width: number;
  height: number;
  /** Device pixels in a CSS pixel. */
  ratio: number;
  /** The middle of a bar, counted from the scene's first; also between bars and past both ends. */
  x: (bar: number) => number;
  y: (price: number) => number;
  /** The bar open at an instant, counted like `x` takes it. */
  barAt: (time: number) => number;
  bar: (bar: number) => FrameBar | null;
  /** From the middle of a bar to that of the next. */
  spacing: number;
  /** Bars on screen, with one more on each side. */
  first: number;
  last: number;
}

/** Colour channel of `0xRRGGBBAA` that says whether anything is seen. */
export const seen = (color: number): boolean => (color & 255) !== 0;

export const dashes = (dash: Dash, width: number): number[] => (dash === 'solid' ? [] : dash === 'dashed' ? [4 + width * 2, 3 + width] : [width, 2 + width]);

/** `value` on a device pixel, for edges that stay sharp. */
export const snap = (value: number, ratio: number): number => Math.round(value * ratio) / ratio;
/** The middle of a line of `width` whose edges fall on device pixels. */
export const snapLine = (value: number, width: number, ratio: number): number => (Math.round(width * ratio) % 2 === 1 ? (Math.floor(value * ratio) + 0.5) / ratio : snap(value, ratio));

const widths = createTextWidthCache();

export interface Type {
  size: number;
  mono: boolean;
  /** Bits: 1 bold, 2 italic. */
  format: number;
}
export const fontOf = ({ size, mono, format }: Type): string => `${(format & 2) !== 0 ? 'italic ' : ''}${(format & 1) !== 0 ? '600 ' : ''}${size}px ${mono ? CANVAS_MONO : CANVAS_SANS}`;
export const LINE_HEIGHT = 1.3;

/** Lines of a text with the room they take. */
export interface Block {
  lines: string[];
  widths: number[];
  width: number;
  height: number;
  /** From one line to the next. */
  step: number;
  font: string;
}

const widthOf = (font: string, text: string, size: number): number => widths.measure(font, text) ?? text.length * size * 0.56;

/** Characters and lines of a text that are set: a script may be anyone's, and a text without an end would hold up every frame. */
const MOST_CHARACTERS = 4_096;
const MOST_LINES = 200;

/** `text` set in `type`, broken at spaces to stay within `wrap` when it is given. */
export function setText(text: string, type: Type, wrap = Number.POSITIVE_INFINITY): Block {
  const font = fontOf(type);
  const broken = text.slice(0, MOST_CHARACTERS).split('\n', MOST_LINES).flatMap((line) => {
    if (wrap === Number.POSITIVE_INFINITY || widthOf(font, line, type.size) <= wrap) return [line];
    const out: string[] = [];
    let current = '';
    for (const word of line.split(' ')) {
      const longer = current === '' ? word : `${current} ${word}`;
      if (current !== '' && widthOf(font, longer, type.size) > wrap) {
        out.push(current);
        current = word;
      } else current = longer;
    }
    return [...out, current];
  });
  const lines = broken.slice(0, MOST_LINES);
  const each = lines.map((line) => widthOf(font, line, type.size));
  const step = type.size * LINE_HEIGHT;
  return { lines, widths: each, width: Math.max(0, ...each), height: lines.length * step, step, font };
}

/** Writes a block into the box at `x`, `y` that is `width` wide, in the current fill colour: the lines that are on a canvas of `height`. */
export function writeText(ctx: Ctx, block: Block, x: number, y: number, width: number, align: 'left' | 'center' | 'right', height: number, outline: string | null = null): void {
  ctx.font = block.font;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  block.lines.forEach((line, i) => {
    if (y + block.step * (i + 1) <= 0 || y + block.step * i >= height) return;
    const free = width - (block.widths[i] ?? 0);
    const at = align === 'left' ? x : align === 'right' ? x + free : x + free / 2;
    const middle = y + block.step * (i + 0.5);
    if (outline !== null) {
      ctx.strokeStyle = outline;
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.setLineDash([]);
      ctx.strokeText(line, at, middle);
    }
    ctx.fillText(line, at, middle);
  });
}

/** Type sizes of labels and of the text at shapes. */
export const LABEL_TYPE: Record<SizeName, number> = { auto: 12, tiny: 9, small: 10, normal: 12, large: 18, huge: 24 };
/** Sizes of marks on the chart; `auto` grows with the bars. */
const MARKS: Record<Exclude<SizeName, 'auto'>, number> = { tiny: 7, small: 10, normal: 15, large: 24, huge: 36 };
export const markSize = (size: SizeName, spacing: number): number => (size === 'auto' ? Math.min(Math.max(spacing * 0.9, 5), 16) : MARKS[size]);

/** Marks that stand on their own; `labelup` and its like are bubbles. */
export const FLAT_MARKS: ReadonlySet<string> = new Set(['xcross', 'cross', 'circle', 'square', 'diamond', 'triangleup', 'triangledown', 'arrowup', 'arrowdown', 'flag']);

/** Fills a mark of `size` pixels around `x`, `y` with the current fill colour. */
export function paintMark(ctx: Ctx, mark: string, x: number, y: number, size: number): void {
  const r = size / 2;
  ctx.beginPath();
  switch (mark) {
    case 'circle':
      ctx.arc(x, y, r, 0, Math.PI * 2);
      break;
    case 'square':
      ctx.rect(x - r, y - r, size, size);
      break;
    case 'diamond':
      polygon(ctx, [[x, y - r], [x + r, y], [x, y + r], [x - r, y]]);
      break;
    case 'triangleup':
      polygon(ctx, [[x, y - r * 0.9], [x + r, y + r * 0.9], [x - r, y + r * 0.9]]);
      break;
    case 'triangledown':
      polygon(ctx, [[x, y + r * 0.9], [x + r, y - r * 0.9], [x - r, y - r * 0.9]]);
      break;
    case 'arrowup':
    case 'arrowdown': {
      const s = mark === 'arrowup' ? 1 : -1;
      const w = r * 0.34;
      polygon(ctx, [[x, y - r * s], [x + r * 0.9, y], [x + w, y], [x + w, y + r * s], [x - w, y + r * s], [x - w, y], [x - r * 0.9, y]]);
      break;
    }
    case 'cross':
    case 'xcross': {
      // A plus, turned for the X.
      const w = r * 0.28;
      const arms: Corner[] = [[w, -r], [w, -w], [r, -w], [r, w], [w, w], [w, r], [-w, r], [-w, w], [-r, w], [-r, -w], [-w, -w], [-w, -r]];
      const [cos, sin] = mark === 'cross' ? [1, 0] : [Math.SQRT1_2, Math.SQRT1_2];
      polygon(ctx, arms.map(([dx, dy]): Corner => [x + dx * cos - dy * sin, y + dx * sin + dy * cos]));
      break;
    }
    case 'flag': {
      const pole = Math.max(1, size * 0.1);
      ctx.rect(x - r * 0.7, y - r, pole, size);
      polygon(ctx, [[x - r * 0.7 + pole, y - r], [x + r, y - r * 0.5], [x - r * 0.7 + pole, y]]);
      break;
    }
    default:
      return;
  }
  ctx.fill();
}

type Corner = [number, number];

/** Adds a closed polygon to the path. */
export function polygon(ctx: Ctx, corners: readonly Corner[]): void {
  corners.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.closePath();
}

/** Where a bubble's pointer leaves it. */
export type Pointer = 'down' | 'up' | 'left' | 'right' | 'lower_left' | 'lower_right' | 'upper_left' | 'upper_right' | 'none';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The box of a bubble of `width` by `height` whose pointer touches `x`, `y`. */
export function bubbleBox(pointer: Pointer, x: number, y: number, width: number, height: number, tip: number): Box {
  const middle = { x: x - width / 2, y: y - height / 2 };
  switch (pointer) {
    case 'down':
      return { x: middle.x, y: y - tip - height, width, height };
    case 'up':
      return { x: middle.x, y: y + tip, width, height };
    case 'left':
      return { x: x + tip, y: middle.y, width, height };
    case 'right':
      return { x: x - tip - width, y: middle.y, width, height };
    case 'lower_left':
      return { x, y: y - tip - height, width, height };
    case 'lower_right':
      return { x: x - width, y: y - tip - height, width, height };
    case 'upper_left':
      return { x, y: y + tip, width, height };
    case 'upper_right':
      return { x: x - width, y: y + tip, width, height };
    case 'none':
      return { ...middle, width, height };
  }
}

/** Fills a bubble and its pointer with the current fill colour. */
export function paintBubble(ctx: Ctx, pointer: Pointer, { x, y, width, height }: Box, tip: { x: number; y: number }): void {
  const radius = Math.min(3, width / 2, height / 2);
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  const half = Math.min(5, width / 2, height / 2);
  switch (pointer) {
    case 'down':
      polygon(ctx, [[tip.x - half, y + height], [tip.x + half, y + height], [tip.x, tip.y]]);
      break;
    case 'up':
      polygon(ctx, [[tip.x - half, y], [tip.x, tip.y], [tip.x + half, y]]);
      break;
    case 'left':
      polygon(ctx, [[x, tip.y - half], [x, tip.y + half], [tip.x, tip.y]]);
      break;
    case 'right':
      polygon(ctx, [[x + width, tip.y - half], [tip.x, tip.y], [x + width, tip.y + half]]);
      break;
    case 'lower_left':
      polygon(ctx, [[x, y + height - radius], [x + half * 1.6, y + height], [tip.x, tip.y]]);
      break;
    case 'lower_right':
      polygon(ctx, [[x + width - half * 1.6, y + height], [x + width, y + height - radius], [tip.x, tip.y]]);
      break;
    case 'upper_left':
      polygon(ctx, [[x + half * 1.6, y], [x, y + radius], [tip.x, tip.y]]);
      break;
    case 'upper_right':
      polygon(ctx, [[x + width, y + radius], [x + width - half * 1.6, y], [tip.x, tip.y]]);
      break;
    case 'none':
      break;
  }
  ctx.fill();
}

/** A stretch of a line on screen, and how far from its start it begins. */
export interface Stretch {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  skipped: number;
}

/** The part of a line inside the canvas (and `pad` around it), carried on past its ends where asked; `null` when none is. */
export function clipLine(x1: number, y1: number, x2: number, y2: number, extend: { start: boolean; end: boolean }, width: number, height: number, pad: number): Stretch | null {
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  const [dx, dy] = [x2 - x1, y2 - y1];
  let from = extend.start ? Number.NEGATIVE_INFINITY : 0;
  let to = extend.end ? Number.POSITIVE_INFINITY : 1;
  for (const [d, start, end, low, high] of [[dx, x1, x2, -pad, width + pad], [dy, y1, y2, -pad, height + pad]] as const) {
    if (d === 0) {
      if (start < low || end > high) return null;
      continue;
    }
    const [a, b] = [(low - start) / d, (high - start) / d];
    from = Math.max(from, Math.min(a, b));
    to = Math.min(to, Math.max(a, b));
  }
  // Two points on top of each other have no direction to go on in.
  if (dx === 0 && dy === 0) return { x1, y1, x2, y2, skipped: 0 };
  if (from > to) return null;
  return { x1: x1 + dx * from, y1: y1 + dy * from, x2: x1 + dx * to, y2: y1 + dy * to, skipped: from * Math.hypot(dx, dy) };
}
