/**
 * The colour of a tile: seven steps from red over grey to green. A step is a round figure for the
 * kind of market and the window, because 3 % is a big day for a stock and a quiet hour for a coin.
 */

/** Red, darker red, dark red, grey, dark green, darker green, green: steps −3 to 3. */
export const HEAT = ['#ef3e4d', '#ab2833', '#5e1c24', '#303032', '#173d2b', '#0e6a41', '#12a05b'] as const;
/** A tile without a figure. */
export const NO_FIGURE = '#1d1d1f';

/** Three thresholds, as fractions: where each darker step is centred. */
export type Steps = readonly [number, number, number];

/** Which of the seven steps `value` belongs to, −3 to 3: the step it is nearest to. */
export function stepOf(value: number, steps: Steps): number {
  const size = Math.abs(value);
  const at = size < steps[0] / 2 ? 0 : size < (steps[0] + steps[1]) / 2 ? 1 : size < (steps[1] + steps[2]) / 2 ? 2 : 3;
  return value < 0 ? -at : at;
}

export function heatColor(value: number | null, steps: Steps): string {
  return value === null || !Number.isFinite(value) ? NO_FIGURE : (HEAT[stepOf(value, steps) + 3] ?? NO_FIGURE);
}

export type Intensity = 0.5 | 1 | 2 | 4;
export const INTENSITIES: readonly Intensity[] = [0.5, 1, 2, 4];

/** Steps with stronger colours (`intensity` above 1: smaller moves count) or weaker ones. */
export function scaled(steps: Steps, intensity: Intensity): Steps {
  return [steps[0] / intensity, steps[1] / intensity, steps[2] / intensity];
}

/** `−3%`, `0.5%`: a step as short as it can be written. */
export function stepLabel(value: number): string {
  const percent = Math.abs(value * 100);
  const text = percent >= 10 ? percent.toFixed(0) : String(Number(percent.toFixed(percent >= 1 ? 1 : 2)));
  return `${value < 0 ? '−' : ''}${text}%`;
}
