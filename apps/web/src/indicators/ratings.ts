/** The technical rating of a symbol in words, from the core's `technical_ratings`. */

import { computeIndicator } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import { toBarArrays } from './series.ts';

export type RatingWord = 'Strong sell' | 'Sell' | 'Neutral' | 'Buy' | 'Strong buy';

/** The published bands of a rating in `[-1, 1]`. */
export function ratingWord(value: number): RatingWord {
  if (value > 0.5) return 'Strong buy';
  if (value > 0.1) return 'Buy';
  if (value < -0.5) return 'Strong sell';
  if (value < -0.1) return 'Sell';
  return 'Neutral';
}

export interface Ratings {
  overall: number;
  averages: number;
  oscillators: number;
}

/** Enough bars for every vote: by then the seed of the 200-bar EMA weighs less than 0.04 %. */
const RATED_BARS = 1_000;

/** The ratings on the newest bar, or `null` before the first vote or when the core refuses the bars. */
export function latestRatings(bars: readonly NormalizedBar[]): Ratings | null {
  const recent = bars.slice(-RATED_BARS);
  if (recent.length === 0) return null;
  try {
    const last = (name: string) => series.find((s) => s.name === name)?.values.at(-1) ?? Number.NaN;
    const series = computeIndicator('technical_ratings', {}, toBarArrays(recent));
    const ratings = { overall: last('value'), averages: last('averages'), oscillators: last('oscillators') };
    return Object.values(ratings).some(Number.isNaN) ? null : ratings;
  } catch {
    return null;
  }
}
