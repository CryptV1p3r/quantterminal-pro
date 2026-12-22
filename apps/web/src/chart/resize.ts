/**
 * Bars of free space right of the newest bar after a chart went from `before` to `after` pixels
 * wide: the same share of the chart, never less than the usual margin. `null` leaves it as it is,
 * which also holds for a chart scrolled back into its history (a negative or small `offset`).
 */
export function offsetAfterResize(offset: number, before: number, after: number, margin: number): number | null {
  if (before <= 0 || after <= 0 || before === after || offset <= margin) return null;
  return Math.max(margin, (offset * after) / before);
}
