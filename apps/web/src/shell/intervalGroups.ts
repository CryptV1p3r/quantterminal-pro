/** The intervals a chart offers: how each is written, their groups, and what someone typed to find or add one. */

import { isValidTimeframe } from '@quantterminal/sdk';

import { byDuration } from '../workspace/barSpan.ts';

const GROUPS = [
  { label: 'Seconds', units: 's', intervals: ['1s', '5s', '10s', '15s', '30s', '45s'] },
  { label: 'Minutes', units: 'm', intervals: ['1m', '2m', '3m', '5m', '10m', '15m', '30m', '45m'] },
  { label: 'Hours', units: 'h', intervals: ['1h', '2h', '3h', '4h', '6h', '8h', '12h'] },
  { label: 'Days', units: 'dwM', intervals: ['1d', '3d', '1w', '1M', '3M', '6M', '12M'] },
] as const;

export interface IntervalGroup {
  label: string;
  intervals: { tf: string; available: boolean }[];
}

/**
 * The groups with something to choose, `others` (added by the user, or stored) in the group of their
 * unit. An interval the chart has no bars for keeps its place and cannot be chosen.
 */
export function intervalGroups(available: (tf: string) => boolean, others: readonly string[] = []): IntervalGroup[] {
  return GROUPS.map((g) => {
    const more = others.filter((tf) => g.units.includes(tf.slice(-1)));
    const all = more.length === 0 ? g.intervals : [...new Set([...g.intervals, ...more])].sort(byDuration);
    return { label: g.label, intervals: all.map((tf) => ({ tf, available: available(tf) })) };
  }).filter((g) => g.intervals.some((i) => i.available || others.includes(i.tf)));
}

const LISTED: ReadonlySet<string> = new Set(GROUPS.flatMap((g) => g.intervals));
/** Whether an interval is one of the groups' own, and so needs no place of its own. */
export const isListed = (tf: string): boolean => LISTED.has(tf);

/** An interval as charts write it: `1D` and `1W`, but `1m` for the minute and `1M` for the month. */
export const intervalLabel = (tf: string): string => tf.replace(/[dw]$/, (unit) => unit.toUpperCase());

const UNITS: Record<string, string> = { s: 'second', m: 'minute', h: 'hour', d: 'day', w: 'week', M: 'month' };
/** `45m` → `45 minutes`. */
export function intervalName(tf: string): string {
  const unit = UNITS[tf.at(-1) ?? ''] ?? '';
  const count = Number(tf.slice(0, -1));
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** What someone typed as a timeframe: `15` is minutes, `4h`, `1D`, `2W`, `1M` (months). `null` when it is not one. */
export function readInterval(text: string): string | null {
  const m = /^(\d{1,4})\s*([smhdw]|min|M)?$/i.exec(text.trim());
  if (m === null) return null;
  const count = Number(m[1]);
  const raw = m[2] ?? 'm';
  const unit = raw === 'M' ? 'M' : raw.toLowerCase() === 'min' ? 'm' : raw.toLowerCase();
  // Whole hours and days are written in the larger unit, the way stored series are named.
  let tf = `${count}${unit}`;
  if (unit === 'm' && count > 0 && count % 1440 === 0) tf = `${count / 1440}d`;
  else if (unit === 'm' && count > 0 && count % 60 === 0) tf = `${count / 60}h`;
  else if (unit === 'h' && count > 0 && count % 24 === 0) tf = `${count / 24}d`;
  return isValidTimeframe(tf) ? tf : null;
}

/** Whether `text` in the search field means `tf`: the start of `5m`, of `5 minutes` or of `minutes`, or the same length in another unit (`60`). */
export function matchesInterval(tf: string, text: string): boolean {
  const typed = text.trim().toLowerCase();
  if (typed === '' || readInterval(text) === tf) return true;
  const name = intervalName(tf);
  return tf.toLowerCase().startsWith(typed.replaceAll(' ', '')) || name.startsWith(typed) || name.split(' ').some((word) => word.startsWith(typed));
}
