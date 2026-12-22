/** Between `datetime-local` fields and epoch milliseconds in an IANA time zone. */

const formats = new Map<string, Intl.DateTimeFormat>();

function partsIn(timeZone: string, ms: number): Record<string, string> {
  let format = formats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    formats.set(timeZone, format);
  }
  return Object.fromEntries(format.formatToParts(ms).map((p) => [p.type, p.value]));
}

/** The wall clock of `timeZone` at `ms`, as if it were UTC. */
function wallClock(ms: number, timeZone: string): number {
  const p = partsIn(timeZone, ms);
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
}

/** `2026-12-22T14:30` in `timeZone`. */
export function localInput(ms: number, timeZone: string): string {
  const p = partsIn(timeZone, ms);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/**
 * The instant a wall clock in `timeZone` shows `text` (`2026-12-22T14:30`, or a date alone). A time
 * that daylight saving skips is read with the offset before the change, as calendars do; one that
 * happens twice is the first of the two. `null` when it is not a time.
 */
export function zonedTime(text: string, timeZone: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text.trim());
  if (m === null) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
  if (!Number.isFinite(wall)) return null;
  const DAY = 86_400_000;
  // The offsets in force around that day: the earlier one decides ties and gaps.
  const before = wall - (wallClock(wall - DAY, timeZone) - (wall - DAY));
  const after = wall - (wallClock(wall + DAY, timeZone) - (wall + DAY));
  if (wallClock(before, timeZone) === wall) return before;
  return wallClock(after, timeZone) === wall ? after : before;
}
