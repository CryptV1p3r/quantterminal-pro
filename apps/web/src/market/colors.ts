/** Diverging red–grey–green scale for percentage changes on heatmaps and seasonals. */

const DOWN = [238, 93, 108] as const;
const FLAT = [44, 47, 52] as const;
const UP = [47, 185, 138] as const;

const mix = (a: readonly number[], b: readonly number[], t: number) =>
  `rgb(${a.map((v, i) => Math.round(v + ((b[i] ?? v) - v) * t)).join(', ')})`;

/** Color of `change` (a fraction) with full intensity at `±range`; grey for missing values. */
export function changeColor(change: number | null | undefined, range: number): string {
  if (change === null || change === undefined || !Number.isFinite(change) || range <= 0) return mix(FLAT, FLAT, 0);
  const t = Math.min(1, Math.abs(change) / range);
  return change >= 0 ? mix(FLAT, UP, t) : mix(FLAT, DOWN, t);
}

/** A range for the scale from the data: the 90th percentile of |change|, at least `floor`. */
export function changeRange(changes: readonly (number | null)[], floor = 0.005): number {
  const abs = changes.filter((c): c is number => c !== null && Number.isFinite(c)).map(Math.abs).sort((a, b) => a - b);
  if (abs.length === 0) return floor;
  const p90 = abs[Math.min(abs.length - 1, Math.floor(abs.length * 0.9))] ?? floor;
  return Math.max(floor, p90);
}
