/** Where a replay begins: the index of the first bar it plays. Every bar before it is on the chart from the start. */

interface Timed {
  ts_open: number;
}

/** Index of the first bar with `ts_open` after (or, with `including`, at) `time`. */
function firstAfter(bars: readonly Timed[], time: number, including: boolean): number {
  let [low, high] = [0, bars.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    const at = bars[middle]?.ts_open ?? 0;
    if (at > time || (including && at === time)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** A replay shows at least one bar and plays at least one. */
const within = (index: number, count: number): number => Math.min(Math.max(1, index), Math.max(1, count - 1));

/** Starts right after the bar that covers `time`: the bar someone clicked is the last one shown. */
export const startAfterBar = (bars: readonly Timed[], time: number): number => within(firstAfter(bars, time, false), bars.length);

/** Starts at a date: the first bar played is the first one that opens then or later. */
export const startAtDate = (bars: readonly Timed[], time: number): number => within(firstAfter(bars, time, true), bars.length);

/** Bars kept before and after a random start, where the series is long enough for both. */
const ROOM = 100;

/** A start anywhere in the series, with some history to look at and some bars to play. `random` is in [0, 1). */
export function randomStart(count: number, random: number): number {
  const room = Math.min(ROOM, Math.floor(count / 4));
  const [first, last] = [Math.max(1, room), Math.max(1, count - 1 - room)];
  return within(first + Math.floor(random * (last - first + 1)), count);
}
