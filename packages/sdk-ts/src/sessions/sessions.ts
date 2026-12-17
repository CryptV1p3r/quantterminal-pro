/**
 * Custom trading sessions: templates in local time and their UTC windows, the input of the
 * core's session analytics (session VWAP with σ bands, initial balance, session volume profiles,
 * session events). The Python SDK (`quantterminal.sessions`) expands templates to the same
 * windows; both carry the built-in templates of `schemas/sessions/templates.json`.
 *
 * Local times that do not exist (the spring-forward gap) move forward by the gap; repeated ones
 * (fall back) take the first occurrence: the "compatible" rule of Temporal and of Python's
 * `fold=0`. Time zone offsets come from `Intl.DateTimeFormat`, so no zone table ships here.
 */

/** A session opening at `start` local time on each ISO weekday in `weekdays` (the day it
 * opens; 1 = Monday) and closing at `end` local time `days` days later. */
export interface SessionTemplate {
  id: string;
  name: string;
  time_zone: string;
  start: string;
  end: string;
  days: number;
  weekdays: number[];
  color: string;
}

/** One occurrence in UTC: `[start_ms, end_ms)`. */
export interface SessionWindowMs {
  start_ms: number;
  end_ms: number;
}

export const SESSION_TEMPLATES: readonly SessionTemplate[] = [
  { id: 'asian_range', name: 'Asian Range', time_zone: 'America/New_York', start: '20:00', end: '00:00', days: 1, weekdays: [1, 2, 3, 4, 7], color: '#f59e0b' },
  { id: 'london', name: 'London', time_zone: 'Europe/London', start: '08:00', end: '16:30', days: 0, weekdays: [1, 2, 3, 4, 5], color: '#3b82f6' },
  { id: 'london_ny_overlap', name: 'London/NY Overlap', time_zone: 'America/New_York', start: '08:00', end: '12:00', days: 0, weekdays: [1, 2, 3, 4, 5], color: '#a855f7' },
  { id: 'us_premarket', name: 'US Pre-Market', time_zone: 'America/New_York', start: '04:00', end: '09:30', days: 0, weekdays: [1, 2, 3, 4, 5], color: '#64748b' },
  { id: 'us_regular', name: 'US Regular Hours', time_zone: 'America/New_York', start: '09:30', end: '16:00', days: 0, weekdays: [1, 2, 3, 4, 5], color: '#22c55e' },
  { id: 'cme_overnight', name: 'CME Overnight', time_zone: 'America/Chicago', start: '17:00', end: '08:30', days: 1, weekdays: [1, 2, 3, 4, 7], color: '#06b6d4' },
  { id: 'tokyo', name: 'Tokyo', time_zone: 'Asia/Tokyo', start: '09:00', end: '15:00', days: 0, weekdays: [1, 2, 3, 4, 5], color: '#ef4444' },
  { id: 'weekend_crypto', name: 'Weekend Crypto', time_zone: 'UTC', start: '00:00', end: '00:00', days: 2, weekdays: [6], color: '#eab308' },
];

const DAY_MS = 86_400_000;
const CLOCK = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const COLOR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

/** A template that failed validation. */
export class SessionTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionTemplateError';
  }
}

/** Minutes after midnight of an `HH:MM` text. */
export function parseClock(text: string): number {
  const match = CLOCK.exec(text);
  if (match === null) throw new SessionTemplateError(`time ${JSON.stringify(text)} is not HH:MM (00:00-23:59)`);
  return Number(match[1]) * 60 + Number(match[2]);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Throws for a zone the runtime does not know. */
export function checkTimeZone(timeZone: string): void {
  try {
    formatter(timeZone);
  } catch {
    throw new SessionTemplateError(`unknown time zone ${JSON.stringify(timeZone)}`);
  }
}

/** Local wall-clock fields at an instant. */
function localFields(instantMs: number, timeZone: string): { y: number; m: number; d: number; minutes: number } {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(instantMs))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return { y: parts.year ?? 0, m: parts.month ?? 0, d: parts.day ?? 0, minutes: (parts.hour ?? 0) * 60 + (parts.minute ?? 0) };
}

/** UTC offset (ms) of a zone at an instant, to the minute. */
export function zoneOffsetMs(instantMs: number, timeZone: string): number {
  const floored = Math.floor(instantMs / 60_000) * 60_000;
  const f = localFields(floored, timeZone);
  return Date.UTC(f.y, f.m - 1, f.d) + f.minutes * 60_000 - floored;
}

/** Epoch ms of local wall-clock time `minutes` after midnight of `y-m-d` in `timeZone`. */
export function localToUtcMs(y: number, m: number, d: number, minutes: number, timeZone: string): number {
  const wall = Date.UTC(y, m - 1, d) + minutes * 60_000;
  const before = zoneOffsetMs(wall - DAY_MS, timeZone);
  const after = zoneOffsetMs(wall + DAY_MS, timeZone);
  const candidates = [...new Set([before, after])]
    .map((offset) => wall - offset)
    .filter((t) => zoneOffsetMs(t, timeZone) === wall - t)
    .sort((a, b) => a - b);
  // Repeated local time: the first occurrence. Missing local time: the offset before the gap.
  return candidates[0] ?? wall - before;
}

/** Validates a template; returns it with sorted, unique weekdays. */
export function checkTemplate(t: SessionTemplate): SessionTemplate {
  const start = parseClock(t.start);
  const end = parseClock(t.end);
  checkTimeZone(t.time_zone);
  if (!Number.isInteger(t.days) || t.days < 0 || t.days > 6) throw new SessionTemplateError('days must be between 0 and 6');
  if (t.days === 0 && end <= start) throw new SessionTemplateError(`session ${JSON.stringify(t.id)} ends before it starts; set days to 1`);
  if (t.weekdays.length === 0 || t.weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
    throw new SessionTemplateError('weekdays must be ISO weekdays 1-7');
  }
  if (!COLOR.test(t.color)) throw new SessionTemplateError(`color ${JSON.stringify(t.color)} is not #rrggbb or #rrggbbaa`);
  return { ...t, weekdays: [...new Set(t.weekdays)].sort((a, b) => a - b) };
}

/** A built-in template by id. */
export function sessionTemplate(id: string): SessionTemplate {
  const t = SESSION_TEMPLATES.find((x) => x.id === id);
  if (t === undefined) throw new SessionTemplateError(`no session template ${JSON.stringify(id)}`);
  return t;
}

/** ISO weekday (1 = Monday) of a civil date. */
function isoWeekday(y: number, m: number, d: number): number {
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return w === 0 ? 7 : w;
}

/** The occurrence opening on local date `y-m-d`, or `null` when the session does not run. */
export function occurrence(t: SessionTemplate, y: number, m: number, d: number): SessionWindowMs | null {
  if (!t.weekdays.includes(isoWeekday(y, m, d))) return null;
  const start = localToUtcMs(y, m, d, parseClock(t.start), t.time_zone);
  const endDate = new Date(Date.UTC(y, m - 1, d) + t.days * DAY_MS);
  const end = localToUtcMs(endDate.getUTCFullYear(), endDate.getUTCMonth() + 1, endDate.getUTCDate(), parseClock(t.end), t.time_zone);
  return end > start ? { start_ms: start, end_ms: end } : null;
}

/** Occurrences of one template that overlap `[startMs, endMs)`, oldest first. */
export function templateWindows(t: SessionTemplate, startMs: number, endMs: number): SessionWindowMs[] {
  const first = localFields(startMs, t.time_zone);
  const last = localFields(endMs, t.time_zone);
  let day = Date.UTC(first.y, first.m - 1, first.d) - (t.days + 1) * DAY_MS;
  const stop = Date.UTC(last.y, last.m - 1, last.d) + DAY_MS;
  const out: SessionWindowMs[] = [];
  for (; day <= stop; day += DAY_MS) {
    const date = new Date(day);
    const w = occurrence(t, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
    if (w === null || w.end_ms <= startMs || w.start_ms >= endMs) continue;
    const previous = out[out.length - 1];
    if (previous !== undefined && w.start_ms < previous.end_ms) previous.end_ms = Math.max(previous.end_ms, w.end_ms);
    else out.push(w);
  }
  return out;
}

/** Windows of several templates over `[startMs, endMs)`, sorted, overlaps merged (the core
 * requires sorted, disjoint windows). */
export function sessionWindows(templates: readonly SessionTemplate[], startMs: number, endMs: number): SessionWindowMs[] {
  const all = templates.flatMap((t) => templateWindows(t, startMs, endMs)).sort((a, b) => a.start_ms - b.start_ms);
  const out: SessionWindowMs[] = [];
  for (const w of all) {
    const previous = out[out.length - 1];
    if (previous !== undefined && w.start_ms < previous.end_ms) previous.end_ms = Math.max(previous.end_ms, w.end_ms);
    else out.push({ ...w });
  }
  return out;
}

/** The window of `t` containing `tMs`, if any. */
export function sessionAt(t: SessionTemplate, tMs: number): SessionWindowMs | null {
  return templateWindows(t, tMs, tMs + 1).find((w) => w.start_ms <= tMs && tMs < w.end_ms) ?? null;
}
