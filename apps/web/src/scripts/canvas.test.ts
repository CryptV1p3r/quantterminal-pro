import { describe, expect, it } from 'vitest';

import { bubbleBox, clipLine, dashes, markSize, setText, snap, snapLine, writeText, type Ctx } from './canvas.ts';

const none = { start: false, end: false };
const both = { start: true, end: true };

describe('clipLine', () => {
  it('keeps the part on the canvas and says how much it left out', () => {
    expect(clipLine(10, 10, 90, 10, none, 100, 100, 0)).toEqual({ x1: 10, y1: 10, x2: 90, y2: 10, skipped: 0 });
    expect(clipLine(-50, 50, 150, 50, none, 100, 100, 0)).toEqual({ x1: 0, y1: 50, x2: 100, y2: 50, skipped: 50 });
    expect(clipLine(-30, 10, -5, 10, none, 100, 100, 0)).toBeNull();
    expect(clipLine(10, 200, 90, 200, none, 100, 100, 0)).toBeNull();
  });

  it('carries a line on past its ends', () => {
    expect(clipLine(40, 40, 60, 60, both, 100, 100, 0)).toMatchObject({ x1: 0, y1: 0, x2: 100, y2: 100 });
    expect(clipLine(40, 40, 60, 60, { start: false, end: true }, 100, 100, 0)).toMatchObject({ x1: 40, y1: 40, x2: 100, y2: 100, skipped: 0 });
    // Straight up: the ends are the edges above and below.
    expect(clipLine(50, 40, 50, 60, both, 100, 100, 0)).toMatchObject({ x1: 50, y1: 0, x2: 50, y2: 100 });
    // Out of sight itself, but its way goes through.
    expect(clipLine(-20, 50, -10, 50, { start: false, end: true }, 100, 100, 0)).toMatchObject({ x1: 0, x2: 100 });
  });

  it('leaves alone what is no line', () => {
    expect(clipLine(Number.NaN, 1, 2, 3, none, 100, 100, 0)).toBeNull();
    expect(clipLine(5, 5, 5, 5, both, 100, 100, 0)).toEqual({ x1: 5, y1: 5, x2: 5, y2: 5, skipped: 0 });
  });
});

describe('edges', () => {
  it('fall on device pixels', () => {
    expect(snap(10.3, 2)).toBe(10.5);
    // A line of one pixel is centred in one, a line of two on the edge between two.
    expect(snapLine(10.3, 1, 1)).toBe(10.5);
    expect(snapLine(10.3, 2, 1)).toBe(10);
    expect(snapLine(10.3, 1, 2)).toBe(10.5);
  });
});

describe('marks and labels', () => {
  it('grow with the bars only when the script leaves the size open', () => {
    expect([markSize('auto', 1), markSize('auto', 10), markSize('auto', 100)]).toEqual([5, 9, 16]);
    expect(markSize('small', 100)).toBe(markSize('small', 1));
  });

  it('stand where their pointer touches the price', () => {
    const at = (pointer: Parameters<typeof bubbleBox>[0]) => bubbleBox(pointer, 100, 50, 40, 20, 5);
    expect(at('down')).toEqual({ x: 80, y: 25, width: 40, height: 20 });
    expect(at('up')).toEqual({ x: 80, y: 55, width: 40, height: 20 });
    expect(at('left')).toEqual({ x: 105, y: 40, width: 40, height: 20 });
    expect(at('right')).toEqual({ x: 55, y: 40, width: 40, height: 20 });
    expect(at('lower_right')).toEqual({ x: 60, y: 25, width: 40, height: 20 });
    expect(at('none')).toEqual({ x: 80, y: 40, width: 40, height: 20 });
  });

  it('break their text at spaces, and at the breaks it has', () => {
    const type = { size: 10, mono: false, format: 0 };
    expect(setText('one\ntwo', type).lines).toEqual(['one', 'two']);
    const wrapped = setText('one two three', type, setText('one two', type).width + 1);
    expect(wrapped.lines).toEqual(['one two', 'three']);
    expect(wrapped.height).toBeCloseTo(26);
    // A word that is wider than the room stays whole.
    expect(setText('impossible', type, 3).lines).toEqual(['impossible']);
  });

  it('are cut when they are longer than anyone reads', () => {
    const type = { size: 10, mono: false, format: 0 };
    expect(setText('x\n'.repeat(40_000), type).lines.length).toBeLessThanOrEqual(200);
    expect(setText('word '.repeat(20_000), type, 30).lines.length).toBeLessThanOrEqual(200);
    expect(setText('x'.repeat(100_000), type).lines.join('').length).toBeLessThanOrEqual(4_096);
  });

  it('write only the lines on the canvas', () => {
    const written: string[] = [];
    const ctx = { fillText: (line: string) => written.push(line) } as unknown as Ctx;
    const block = setText(Array.from({ length: 100 }, (_, i) => `l${i}`).join('\n'), { size: 10, mono: false, format: 0 });
    // Lines are 13 pixels high: the first ten are above the canvas, the canvas holds four more.
    writeText(ctx, block, 0, -130, 100, 'left', 52);
    expect(written).toEqual(['l10', 'l11', 'l12', 'l13']);
  });

  it('have dashes that grow with the line', () => {
    expect(dashes('solid', 3)).toEqual([]);
    expect(dashes('dotted', 2)).toEqual([2, 4]);
    expect(dashes('dashed', 1)).toEqual([6, 4]);
  });
});
