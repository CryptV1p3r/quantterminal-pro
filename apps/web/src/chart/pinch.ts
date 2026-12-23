/** Two fingers on a chart whose own gestures are off: the bars under them stay under them. */

export interface LogicalSpan {
  from: number;
  to: number;
}

/** Fingers closer together than this move the chart but no longer scale it. */
const MIN_APART_PX = 24;

/**
 * The bars to show after two fingers moved from `before` to `after` (x of each, in pixels of a
 * chart `width` wide that showed `span` when they came down).
 */
export function pinchedSpan(span: LogicalSpan, width: number, before: readonly [number, number], after: readonly [number, number]): LogicalSpan {
  const perPixel = (span.to - span.from) / width;
  const [apart, now] = [Math.abs(before[1] - before[0]), Math.abs(after[1] - after[0])];
  const scale = apart < MIN_APART_PX || now < MIN_APART_PX ? 1 : apart / now;
  const held = span.from + ((before[0] + before[1]) / 2) * perPixel;
  const from = held - ((after[0] + after[1]) / 2) * perPixel * scale;
  return { from, to: from + width * perPixel * scale };
}
