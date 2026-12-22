/**
 * Placing a drawing, step by step: each click fixes the point under the pointer and starts the
 * next one, a press-drag-release fixes two points at once, and a brush follows the pointer while
 * the button is down.
 */

import { ANCHOR_COUNT, extendStroke, type Anchor, type DrawingKind, type Point } from './model.ts';

export interface Placing {
  kind: DrawingKind;
  /** The fixed points, then the one that follows the pointer. */
  anchors: Anchor[];
  fixed: number;
  /** Where the button was last pressed. */
  start: Point;
  /** Pixel positions of a brush stroke's points. */
  stroke: Point[] | null;
}

/** The first press of a tool that takes more than one point. */
export function startPlacing(kind: DrawingKind, anchor: Anchor, at: Point): Placing {
  return ANCHOR_COUNT[kind] === 'free'
    ? { kind, anchors: [anchor], fixed: 1, start: at, stroke: [at] }
    : { kind, anchors: [anchor, anchor], fixed: 1, start: at, stroke: null };
}

/** The pointer moved. */
export function movePlacing(placing: Placing, anchor: Anchor, at: Point): Placing {
  if (placing.stroke !== null) {
    const { anchors, points } = extendStroke(placing.anchors, placing.stroke, anchor, at);
    return { ...placing, anchors, stroke: points, fixed: anchors.length };
  }
  return { ...placing, anchors: [...placing.anchors.slice(0, placing.fixed), anchor] };
}

/** Fixes the point under the pointer; `done` when the drawing has all it needs. */
export function fixPoint(placing: Placing, anchor: Anchor, at: Point): { placing: Placing; done: boolean } {
  const anchors = [...placing.anchors.slice(0, placing.fixed), anchor];
  const count = ANCHOR_COUNT[placing.kind];
  if (typeof count === 'number' && anchors.length >= count) return { placing: { ...placing, anchors: anchors.slice(0, count), fixed: count }, done: true };
  return { placing: { ...placing, anchors: [...anchors, anchor], fixed: anchors.length, start: at }, done: false };
}

/** The points of a path ended by a double click, whose second click repeats the last point. */
export function finishPath(placing: Placing): Anchor[] {
  return placing.anchors.slice(0, placing.fixed).filter((a, i, all) => {
    const before = all[i - 1];
    return before === undefined || before.time !== a.time || before.price !== a.price;
  });
}

/** `to` moved onto the horizontal, vertical or 45° line through `from` nearest to it (Shift while drawing). */
export function constrain(from: Point, to: Point): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const length = dx * Math.cos(angle) + dy * Math.sin(angle);
  return { x: from.x + length * Math.cos(angle), y: from.y + length * Math.sin(angle) };
}
