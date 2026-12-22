import { TickMarkType, type TickMarkFormatter, type Time, type TimeFormatterFn } from 'lightweight-charts';

/**
 * Axis and crosshair labels in an IANA time zone. Lightweight Charts keeps every time in UTC
 * (bars are never shifted); only the labels are written in the zone. Tick marks are placed by
 * the library on UTC boundaries, so a "day" mark that falls inside the zone's day is labelled
 * with its time instead of a misleading date.
 */
export interface ZonedFormatters {
  timeFormatter: TimeFormatterFn;
  tickMarkFormatter: TickMarkFormatter;
}

const cache = new Map<string, ZonedFormatters>();

/** Seconds since the epoch of a chart time (the charts only use UTC timestamps). */
function seconds(time: Time): number | null {
  return typeof time === 'number' ? time : null;
}

export function zonedFormatters(timeZone: string): ZonedFormatters {
  const hit = cache.get(timeZone);
  if (hit !== undefined) return hit;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const read = (s: number) => {
    const out: Record<string, string> = {};
    for (const p of parts.formatToParts(new Date(s * 1000))) out[p.type] = p.value;
    return {
      year: out.year ?? '',
      month: out.month ?? '',
      day: out.day ?? '',
      weekday: out.weekday ?? '',
      hm: `${out.hour ?? '00'}:${out.minute ?? '00'}`,
      seconds: out.second ?? '00',
    };
  };
  const formatters: ZonedFormatters = {
    timeFormatter: (time) => {
      const s = seconds(time);
      if (s === null) return String(time);
      const p = read(s);
      return `${p.weekday} ${p.day} ${p.month} '${p.year.slice(-2)}  ${p.hm}`;
    },
    tickMarkFormatter: (time, type) => {
      const s = seconds(time);
      if (s === null) return null;
      const p = read(s);
      switch (type) {
        case TickMarkType.Year:
          return p.year;
        case TickMarkType.Month:
          return p.month;
        case TickMarkType.DayOfMonth:
          return p.hm === '00:00' ? p.day : p.hm;
        case TickMarkType.Time:
          return p.hm;
        case TickMarkType.TimeWithSeconds:
          return `${p.hm}:${p.seconds}`;
        default:
          return null;
      }
    },
  };
  cache.set(timeZone, formatters);
  return formatters;
}

/** The axis label of an epoch-millisecond time in `timeZone`, as the crosshair writes it. */
export const axisTimeLabel = (ms: number, timeZone: string): string => String(zonedFormatters(timeZone).timeFormatter(Math.floor(ms / 1000) as Time));
