import { TickMarkType, type TickMarkFormatter, type Time, type TimeFormatterFn } from 'lightweight-charts';

import { MONTHS, clockText, dateText, DEFAULT_DATE_STYLE, type DateParts, type DateStyle } from './dateStyle.ts';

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

const clocks = new Map<string, Intl.DateTimeFormat>();
const cache = new Map<string, ZonedFormatters>();

/** What a calendar and a clock in `timeZone` show at `ms`. */
export function partsAt(ms: number, timeZone: string): DateParts {
  let clock = clocks.get(timeZone);
  if (clock === undefined) {
    clock = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    clocks.set(timeZone, clock);
  }
  const out: Record<string, string> = {};
  for (const p of clock.formatToParts(ms)) out[p.type] = p.value;
  const n = (key: string) => Number(out[key] ?? 0);
  return { year: n('year'), month: n('month'), day: n('day'), weekday: out.weekday ?? '', hour: n('hour'), minute: n('minute'), second: n('second') };
}

/** Seconds since the epoch of a chart time (the charts only use UTC timestamps). */
function seconds(time: Time): number | null {
  return typeof time === 'number' ? time : null;
}

export function zonedFormatters(timeZone: string, style: DateStyle = DEFAULT_DATE_STYLE): ZonedFormatters {
  const { dateFormat, weekday, hours12 } = style;
  const key = `${timeZone}|${dateFormat}|${weekday}|${hours12}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const formatters: ZonedFormatters = {
    timeFormatter: (time) => {
      const s = seconds(time);
      if (s === null) return String(time);
      const p = partsAt(s * 1000, timeZone);
      return `${weekday ? `${p.weekday} ` : ''}${dateText(p, dateFormat)}  ${clockText(p, hours12)}`;
    },
    tickMarkFormatter: (time, type) => {
      const s = seconds(time);
      if (s === null) return null;
      const p = partsAt(s * 1000, timeZone);
      switch (type) {
        case TickMarkType.Year:
          return String(p.year);
        case TickMarkType.Month:
          return MONTHS[p.month - 1] ?? '';
        case TickMarkType.DayOfMonth:
          return p.hour === 0 && p.minute === 0 ? String(p.day) : clockText(p, hours12);
        case TickMarkType.Time:
          return clockText(p, hours12);
        case TickMarkType.TimeWithSeconds:
          return clockText(p, hours12, true);
        default:
          return null;
      }
    },
  };
  cache.set(key, formatters);
  return formatters;
}

/** The axis label of an epoch-millisecond time in `timeZone`, as the crosshair writes it. */
export const axisTimeLabel = (ms: number, timeZone: string, style?: DateStyle): string => String(zonedFormatters(timeZone, style).timeFormatter(Math.floor(ms / 1000) as Time));
