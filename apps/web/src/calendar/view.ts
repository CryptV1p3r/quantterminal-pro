/** What the calendar shows of the stored events: weeks and days of a time zone, filters, and figures as text. */

import type { MacroEvent } from '@quantterminal/sdk';

import { readStored, writeStored } from '../mobile/storage.ts';
import { localInput, zonedTime } from '../shell/zonedTime.ts';
import { decimalsOf, eventIndicator } from './events.ts';
import { CATEGORIES, categoryOf, rounded, type Category } from './indicators.ts';
import type { Point } from './parse.ts';

// -- what is shown -----------------------------------------------------------------------------------

export interface CalendarSettings {
  minImportance: 1 | 2 | 3;
  /** Shown countries; none chosen means all. */
  countries: string[];
  /** Shown kinds of event; none chosen means all. */
  categories: Category[];
  /** Events are marked on the charts. */
  onCharts: boolean;
}

export const DEFAULT_SETTINGS: CalendarSettings = { minImportance: 1, countries: [], categories: [], onCharts: false };
const SETTINGS_KEY = 'qt.calendar';

/** The settings in `raw`, with what does not make sense left out. */
export function readSettings(raw: unknown): CalendarSettings {
  const s = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<Record<keyof CalendarSettings, unknown>>;
  const words = (list: unknown) => (Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
  return {
    minImportance: s.minImportance === 2 || s.minImportance === 3 ? s.minImportance : 1,
    countries: words(s.countries).filter((c) => /^[A-Z]{2,3}$/.test(c)),
    categories: words(s.categories).filter((c): c is Category => c in CATEGORIES),
    onCharts: s.onCharts === true,
  };
}

export function loadSettings(): CalendarSettings {
  try {
    return readSettings(JSON.parse(readStored(SETTINGS_KEY) ?? 'null'));
  } catch {
    return DEFAULT_SETTINGS;
  }
}
export const saveSettings = (settings: CalendarSettings): void => writeStored(SETTINGS_KEY, JSON.stringify(settings));

export const eventCategory = (event: MacroEvent): Category => eventIndicator(event)?.category ?? categoryOf(event.name);

export function filterEvents(events: readonly MacroEvent[], s: CalendarSettings): MacroEvent[] {
  return events.filter(
    (e) => e.importance >= s.minImportance && (s.countries.length === 0 || s.countries.includes(e.country)) && (s.categories.length === 0 || s.categories.includes(eventCategory(e))),
  );
}

/** `list` with `item` taken out or put in. */
export const toggled = <T>(list: readonly T[], item: T): T[] => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

const NAMES: Record<string, string> = { US: 'United States', EU: 'Euro area', UK: 'United Kingdom', WW: 'Worldwide' };
const regions = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'code' });
export const countryName = (code: string): string => NAMES[code] ?? (/^[A-Z]{2}$/.test(code) ? (regions.of(code) ?? code) : code);

// -- days ----------------------------------------------------------------------------------------------

const at = (day: string): number => Date.parse(`${day}T00:00:00Z`);
export const addDays = (day: string, n: number): string => new Date(at(day) + n * 86_400_000).toISOString().slice(0, 10);

/** The day of `ts` in `zone`, `2026-12-25`. */
export const dayIn = (ts: number, zone: string): string => localInput(ts, zone).slice(0, 10);

/** The Monday of the week that `day` is in. */
export const mondayOf = (day: string): string => addDays(day, -((new Date(at(day)).getUTCDay() + 6) % 7));

/** The instants between which the week from `monday` lies in `zone`. */
export const weekBounds = (monday: string, zone: string): { from: number; to: number } => ({ from: zonedTime(monday, zone) ?? at(monday), to: zonedTime(addDays(monday, 7), zone) ?? at(addDays(monday, 7)) });

const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' });
const LONG_DAY = part({ weekday: 'long', day: 'numeric', month: 'long' });
const MONTH = part({ month: 'long' });
const MONTH_YEAR = part({ month: 'long', year: 'numeric' });
const FULL = part({ day: 'numeric', month: 'long', year: 'numeric' });
const SHORT = part({ day: 'numeric', month: 'short' });

/** `Friday 25 December`. */
export const dayLabel = (day: string): string => LONG_DAY.format(at(day)).replace(',', '');

/** `21–27 December 2026`, `28 December 2026 – 3 January 2027`. */
export function weekLabel(monday: string): string {
  const [from, to] = [new Date(at(monday)), new Date(at(addDays(monday, 6)))];
  if (from.getUTCFullYear() !== to.getUTCFullYear()) return `${FULL.format(from)} – ${FULL.format(to)}`;
  if (from.getUTCMonth() !== to.getUTCMonth()) return `${from.getUTCDate()} ${MONTH.format(from)} – ${FULL.format(to)}`;
  return `${from.getUTCDate()}–${FULL.format(to)}`;
}

/** `21–27 Dec`, `28 Dec – 3 Jan`: the week where there is little room. */
export function shortWeekLabel(monday: string): string {
  const [from, to] = [new Date(at(monday)), new Date(at(addDays(monday, 6)))];
  return from.getUTCMonth() === to.getUTCMonth() ? `${from.getUTCDate()}–${SHORT.format(to)}` : `${SHORT.format(from)} – ${SHORT.format(to)}`;
}

export interface Day {
  day: string;
  events: MacroEvent[];
}

export const isHoliday = (event: MacroEvent): boolean => eventCategory(event) === 'holiday';

/** The seven days of the week from `monday`, with their events in the order they come after the holidays, which last all day. */
export function weekDays(events: readonly MacroEvent[], monday: string, zone: string): Day[] {
  const days = Array.from({ length: 7 }, (_, i): Day => ({ day: addDays(monday, i), events: [] }));
  const { from, to } = weekBounds(monday, zone);
  for (const e of events) {
    if (e.ts < from || e.ts >= to) continue;
    days.find((d) => d.day === dayIn(e.ts, zone))?.events.push(e);
  }
  for (const d of days) d.events.sort((a, b) => Number(isHoliday(b)) - Number(isHoliday(a)) || a.ts - b.ts || b.importance - a.importance || (a.country < b.country ? -1 : a.country > b.country ? 1 : 0) || (a.event_id < b.event_id ? -1 : 1));
  return days;
}

/** The week nearest to that of `monday` that has events, before it (`-1`) or after it (`1`). */
export function nearestWeek(events: readonly MacroEvent[], monday: string, zone: string, direction: -1 | 1): string | null {
  const { from, to } = weekBounds(monday, zone);
  const event = direction === 1 ? events.reduce<MacroEvent | null>((best, e) => (e.ts >= to && (best === null || e.ts < best.ts) ? e : best), null) : events.reduce<MacroEvent | null>((best, e) => (e.ts < from && (best === null || e.ts > best.ts) ? e : best), null);
  return event === null ? null : mondayOf(dayIn(event.ts, zone));
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** How long until something: `45 s`, `14 min`, `2 h 05 min`, `3 days`. */
export function countdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1_000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10) return `${minutes} min ${String(seconds % 60).padStart(2, '0')} s`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ${String(minutes % 60).padStart(2, '0')} min` : plural(Math.floor(hours / 24), 'day');
}

// -- figures -------------------------------------------------------------------------------------------

const SUFFIXES = new Set(['%', 'K', 'M', 'B', 'T']);

/** A figure with its unit: `3.7%`, `-6K`, `1,234.5`. */
export function figureText(value: number, unit: string | null, decimals: number): string {
  const number = rounded(value, decimals).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return `${number}${unit !== null && SUFFIXES.has(unit) ? unit : ''}`;
}

/** `event`'s figure as text, a dash without one. */
export const eventFigure = (event: MacroEvent, value: number | null): string => (value === null ? '—' : figureText(value, event.unit, decimalsOf(event)));

/** `0.1% above the forecast of 0.2%`, once the figure is out and there is something to hold it against. */
export function comparison(event: MacroEvent): string | null {
  const [reference, name] = event.forecast === null ? [event.previous, 'previous figure'] : [event.forecast, 'forecast'];
  if (event.actual === null || reference === null) return null;
  const gap = rounded(event.actual - reference, decimalsOf(event));
  const of = `the ${name} of ${eventFigure(event, reference)}`;
  return gap === 0 ? `In line with ${of}` : `${eventFigure(event, Math.abs(gap)).replace(/%$/, ' points')} ${gap > 0 ? 'above' : 'below'} ${of}`;
}

/** `November 2026`, `Q3 2026` or `10 December 2026`. */
export function periodLabel(period: string): string {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter !== null) return `Q${quarter[2]} ${quarter[1]}`;
  return period.length === 7 ? MONTH_YEAR.format(at(`${period}-01`)) : FULL.format(at(period));
}

/** Changes are drawn as columns from zero; a level that stays far from zero is a line, or its moves would not be seen. */
export function chartForm(points: readonly Point[]): 'columns' | 'line' {
  const values = points.map((p) => p.value);
  const [low, high] = [Math.min(...values), Math.max(...values)];
  return low > 0 && low > 0.4 * high ? 'line' : high < 0 && high < 0.4 * low ? 'line' : 'columns';
}
