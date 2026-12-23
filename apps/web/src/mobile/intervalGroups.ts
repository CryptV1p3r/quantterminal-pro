/** The intervals offered on a phone, in groups, and which of them the chart can show. */

const GROUPS = [
  { label: 'Seconds', intervals: ['1s', '5s', '10s', '15s', '30s', '45s'] },
  { label: 'Minutes', intervals: ['1m', '2m', '3m', '5m', '10m', '15m', '30m', '45m'] },
  { label: 'Hours', intervals: ['1h', '2h', '3h', '4h', '6h', '8h', '12h'] },
  { label: 'Days and longer', intervals: ['1d', '3d', '1w', '1M'] },
] as const;

export interface IntervalGroup {
  label: string;
  intervals: { tf: string; available: boolean }[];
}

/** The groups with something to choose; an interval the chart has no bars for keeps its place and cannot be chosen. */
export function intervalGroups(available: (tf: string) => boolean): IntervalGroup[] {
  return GROUPS.map((g) => ({ label: g.label, intervals: g.intervals.map((tf) => ({ tf, available: available(tf) })) })).filter((g) => g.intervals.some((i) => i.available));
}

const LISTED: ReadonlySet<string> = new Set(GROUPS.flatMap((g) => g.intervals));
/** Whether an interval is one of the groups' own, and so needs no place of its own. */
export const isListed = (tf: string): boolean => LISTED.has(tf);
