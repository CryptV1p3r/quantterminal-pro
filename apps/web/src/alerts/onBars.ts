/**
 * Alerts that are worked out bar by bar: indicators, several conditions together, and anything that
 * waits for a bar to close. Each condition is true or not at a bar, compared with the bar before
 * where it is about crossing, and an alert fires at the bar where all of them are.
 */

import type { NormalizedBar } from '@quantterminal/sdk';

import { barEnd } from '../workspace/barSpan.ts';
import { clausesOf, isEvent, type Clause, type PriceAlert } from './priceAlerts.ts';

/** A value at every bar, `NaN` where there is none. */
export type AtBar = (i: number) => number;

/** What a condition compares: the line watched and the one or two it is held against. */
export interface ClauseValues {
  a: AtBar;
  b: AtBar;
  b2: AtBar | null;
}

/** Whether a condition is true at bar `i`. Without a value on either side it is not. */
export function holds({ condition, percent }: Pick<Clause, 'condition' | 'percent'>, { a, b, b2 }: ClauseValues, i: number): boolean {
  const [now, level] = [a(i), b(i)];
  if (Number.isNaN(now) || Number.isNaN(level)) return false;
  const share = (percent ?? 0) / 100;
  switch (condition) {
    case 'above':
      return now > level;
    case 'below':
      return now < level;
    case 'rising':
      return now >= level * (1 + share);
    case 'falling':
      return now <= level * (1 - share);
    case 'moving':
      return now >= level * (1 + share) || now <= level * (1 - share);
    default:
      break;
  }
  const [before, was] = [a(i - 1), b(i - 1)];
  if (Number.isNaN(before) || Number.isNaN(was)) return false;
  if (condition === 'entering' || condition === 'leaving') {
    const [other, wasOther] = [b2?.(i) ?? Number.NaN, b2?.(i - 1) ?? Number.NaN];
    if (Number.isNaN(other) || Number.isNaN(wasOther)) return false;
    const inside = now >= Math.min(level, other) && now <= Math.max(level, other);
    const wasInside = before >= Math.min(was, wasOther) && before <= Math.max(was, wasOther);
    return condition === 'entering' ? inside && !wasInside : !inside && wasInside;
  }
  const up = before <= was && now > level;
  const down = before >= was && now < level;
  return condition === 'crossing' ? up || down : condition === 'crossing_up' ? up : down;
}

/** The last bar an alert was looked at on. */
export interface BarLook {
  /** Its open time. */
  ts: number;
  /** Everything was true there. */
  held: boolean;
  /** The open time of the last bar the alert fired on. */
  fired: number | null;
}

/** A bar counts as closed this long after its time is up, unless the next one says so sooner: the last trades arrive late. */
const CLOSE_GRACE_MS = 2_000;

/** The newest bar that has closed, or -1. */
export function closedIndex(bars: readonly NormalizedBar[], now: number): number {
  const last = bars.at(-1);
  if (last === undefined) return -1;
  const ends = barEnd(last.ts_open, last.timeframe);
  return now >= ends + CLOSE_GRACE_MS ? bars.length - 1 : bars.length - 2;
}

/** Bars looked at after a pause at most: what is older is no news. */
const MOST_BARS = 500;

/**
 * Looks at every bar up to `newest` that `seen` has not covered. The first look only notes where things
 * stand: what happened before the alert was made is no news, except that conditions which say where
 * something is, and are true already, fire at once. After that an alert fires once a bar at most.
 */
export function lookAtBars(alert: PriceAlert, times: ArrayLike<number>, values: readonly ClauseValues[], newest: number, seen: BarLook | null): { look: BarLook; firedAt: number | null } | null {
  const ts = times[newest];
  if (newest < 0 || ts === undefined) return null;
  const clauses = clausesOf(alert);
  const all = (i: number) => i >= 0 && clauses.every((clause, k) => values[k] !== undefined && holds(clause, values[k], i));
  const event = clauses.some((clause) => isEvent(clause.condition));
  if (seen === null) {
    const held = all(newest);
    const fires = held && !event && alert.fires === 0;
    return { look: { ts, held, fired: fires ? ts : null }, firedAt: fires ? newest : null };
  }
  // The bars were read anew and end earlier: there is nothing to look at yet.
  if (ts < seen.ts) return { look: seen, firedAt: null };
  let { fired } = seen;
  let [firedAt, held]: [number | null, boolean] = [null, seen.held];
  let from = newest;
  while (from > 0 && newest - from < MOST_BARS && (times[from - 1] ?? 0) >= seen.ts) from -= 1;
  for (let i = from; i <= newest; i += 1) {
    const at = times[i] ?? 0;
    const same = at === seen.ts;
    const now = all(i);
    // Being somewhere is news on arriving there; a crossing is news by itself.
    const news = now && (event || !all(i - 1)) && !(same && seen.held);
    if (news && fired !== at) [fired, firedAt] = [at, i];
    held = now;
  }
  return { look: { ts, held, fired }, firedAt };
}
