/**
 * How long bars last. Seconds to weeks have a fixed length; months go by the calendar (UTC), so
 * the end of one is worked out from its start and `spanOf` gives their average.
 */

import { timeframeDurationMs } from '@quantterminal/sdk';

const MONTH_MS = (365.2425 / 12) * 86_400_000;
/** What bars of a timeframe nobody knows count as. */
const UNKNOWN_MS = 60_000;

/** How many calendar months a timeframe lasts (`3M`), or `null` for one of fixed length. */
export function monthsOf(timeframe: string): number | null {
  const count = /^([1-9]\d*)M$/.exec(timeframe)?.[1];
  return count === undefined ? null : Number(count);
}

/** The length of a timeframe's bars in ms, an average for months: for sorting, and for steps past the last bar. */
export function spanOf(timeframe: string): number {
  const months = monthsOf(timeframe);
  return months === null ? (timeframeDurationMs(timeframe) ?? UNKNOWN_MS) : Math.round(months * MONTH_MS);
}

/** When the bar that opened at `openMs` is over. */
export function barEnd(openMs: number, timeframe: string): number {
  const months = monthsOf(timeframe);
  if (months === null) return openMs + spanOf(timeframe);
  const d = new Date(openMs);
  return openMs - Date.UTC(d.getUTCFullYear(), d.getUTCMonth()) + Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months);
}

/** Sorts timeframes, the shorter first. */
export const byDuration = (a: string, b: string): number => spanOf(a) - spanOf(b);
