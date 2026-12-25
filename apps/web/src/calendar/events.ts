/**
 * Turns what the sources sent into calendar events. The week's export says what is due, with
 * forecasts; the offices' release dates fill the weeks it does not cover; and the offices' own
 * figures become the actual values once they are out. Everything here is a function of its inputs, so
 * the rules that keep a wrong figure out can be tested.
 */

import type { MacroEvent } from '@quantterminal/sdk';

import { localInput, zonedTime } from '../shell/zonedTime.ts';
import { figure, history, INDICATORS, indicatorById, indicatorOf, isOut, periodAt, plainTitle, rounded, type Indicator } from './indicators.ts';
import { periodBefore, type Point, type Published, type Release, type WeekRow } from './parse.ts';
import type { Office, ValueFeed } from './sources.ts';

/** Rows the calendar writes itself. Those a file brought in are never touched. */
const LIVE = 'live:';
export const WEEK_SOURCE = 'forexfactory';

const DAY = 86_400_000;
/** An event this old gets no figure any more: by then the office may have revised it. */
export const FILL_MS = 21 * DAY;

/** What is known of the sources at the moment. */
export interface Known {
  week: readonly WeekRow[] | null;
  /** Release dates of each office that sent some. */
  releases: Partial<Record<Office, readonly Release[]>>;
  /** Published series by feed, then by id. */
  values: Partial<Record<ValueFeed, Record<string, Published>>>;
}

export const isLive = (event: Pick<MacroEvent, 'event_id'>): boolean => event.event_id.startsWith(LIVE);

/** The indicator an event of ours is about. */
export function eventIndicator(event: Pick<MacroEvent, 'event_id'>): Indicator | null {
  const id = /^live:([a-z0-9-]+):/.exec(event.event_id)?.[1];
  return id === undefined ? null : indicatorById(id);
}

const SIZES: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

/** `0.4%`, `-20.1B`, `101.6` as a number and its unit; `null` for text such as an auction's `4.21|2.5`. */
export function parseFigure(words: string): { value: number; unit: string | null } | null {
  const m = /^[<>]?(-?\d[\d,]*(?:\.\d+)?)\s*([%KMBT])?$/.exec(words.trim());
  return m === null ? null : { value: Number((m[1] ?? '').replaceAll(',', '')), unit: m[2] ?? null };
}

/** `figure` in `unit`: `999K` is 0.999 in millions. A percentage and a count cannot be brought together. */
function inUnit(figure: { value: number; unit: string | null } | null, unit: string | null): number | null {
  if (figure === null) return null;
  if (figure.unit === unit) return figure.value;
  const [from, to] = [SIZES[figure.unit ?? ''], SIZES[unit ?? '']];
  if (from !== undefined && to !== undefined) return Number((figure.value * (from / to)).toPrecision(12));
  return figure.value === 0 || figure.unit === null ? figure.value : null;
}

/** The Sunday in New York on which the week of `ts` begins: how the export cuts its weeks. */
export function weekStart(ts: number): number {
  const today = localInput(ts, 'America/New_York').slice(0, 10);
  const noon = Date.parse(`${today}T12:00:00Z`);
  const sunday = new Date(noon - new Date(noon).getUTCDay() * DAY).toISOString().slice(0, 10);
  return zonedTime(sunday, 'America/New_York') ?? noon;
}

const dayOf = (ts: number): string => localInput(ts, 'America/New_York').slice(0, 10);
const slug = (words: string): string => words.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const published = (known: Known, indicator: Indicator): Published | null => (indicator.series === undefined ? null : (known.values[indicator.series.feed]?.[indicator.series.id] ?? null));
const datesOf = (known: Known, indicator: Indicator): readonly Release[] => (indicator.release === undefined ? [] : (known.releases[indicator.release.office] ?? []));

/** The figure that the one of `ts` replaces, as the office has it now. */
function before(known: Known, indicator: Indicator, ts: number): number | null {
  const series = published(known, indicator);
  const period = periodAt(indicator, ts, datesOf(known, indicator));
  if (series === null || period === null) return null;
  if (indicator.lag === 'day') {
    const last = series.points.findLast((p) => p.period < period);
    return last === undefined ? null : figure(indicator, series, last.period);
  }
  const out = isOut(indicator, series, ts);
  // What a revision replaced is no longer published once it is out.
  if (out && indicator.estimates === true) return null;
  const estimate = out ? null : figure(indicator, series, period);
  const earlier = periodBefore(period, 1);
  return estimate ?? (earlier === null ? null : figure(indicator, series, earlier));
}

/** The figure that came out at `ts`, once its office has published it for the period that was due. */
function released(known: Known, indicator: Indicator, ts: number): number | null {
  const series = published(known, indicator);
  const period = periodAt(indicator, ts, datesOf(known, indicator));
  return series === null || period === null || !isOut(indicator, series, ts) ? null : figure(indicator, series, period);
}

/** The period an event's figure is for, and its indicator's figures up to then, oldest first. */
export function readingOf(known: Known, event: MacroEvent): { period: string | null; points: Point[] } {
  const indicator = eventIndicator(event);
  if (indicator === null) return { period: null, points: [] };
  const period = periodAt(indicator, event.ts, datesOf(known, indicator));
  const series = published(known, indicator);
  return { period, points: series === null || period === null ? [] : history(indicator, series).filter((p) => p.period <= period) };
}

const ESTIMATES: Record<string, string> = { prelim: 'preliminary', 'prelim flash': 'preliminary flash' };

function draft(indicator: Indicator, ts: number, source: string, about: Partial<MacroEvent> = {}): MacroEvent {
  return {
    event_id: `${LIVE}${indicator.id}:${dayOf(ts)}`,
    ts,
    country: indicator.country,
    name: indicator.name,
    importance: indicator.importance,
    actual: null,
    forecast: null,
    previous: null,
    unit: indicator.unit,
    source,
    ...about,
  };
}

/** The export's rows as events, with the figures that belong beside them. */
function weekEvents(rows: readonly WeekRow[]): MacroEvent[] {
  const out = new Map<string, MacroEvent>();
  const add = (event: MacroEvent) => {
    let id = event.event_id;
    for (let n = 2; out.has(id); n += 1) id = `${event.event_id}:${n}`;
    out.set(id, { ...event, event_id: id });
  };
  const listed = new Set<string>();
  for (const row of rows) {
    const [forecast, previous] = [parseFigure(row.forecast), parseFigure(row.previous)];
    const match = indicatorOf(row.country, row.title);
    if (match === null) {
      const unit = forecast?.unit ?? previous?.unit ?? null;
      add({
        event_id: `${LIVE}${row.country.toLowerCase()}-${slug(row.title)}:${dayOf(row.ts)}`,
        ts: row.ts,
        country: row.country,
        name: plainTitle(row.title),
        importance: row.impact,
        actual: null,
        forecast: inUnit(forecast, unit),
        previous: inUnit(previous, unit),
        unit,
        source: WEEK_SOURCE,
      });
      continue;
    }
    const { indicator, estimate } = match;
    listed.add(indicator.id);
    add(
      draft(indicator, row.ts, WEEK_SOURCE, {
        name: estimate === null ? indicator.name : `${indicator.name} (${ESTIMATES[estimate] ?? estimate})`,
        importance: row.impact,
        forecast: inUnit(forecast, indicator.unit),
        previous: inUnit(previous, indicator.unit),
      }),
    );
  }
  for (const event of [...out.values()]) {
    const id = eventIndicator(event)?.id;
    for (const beside of INDICATORS) if (id !== undefined && beside.with === id && !listed.has(beside.id)) add(draft(beside, event.ts, WEEK_SOURCE));
  }
  return [...out.values()];
}

/** The offices' own release dates as events, for weeks that no export covers. A rate decision tells its day itself: a central bank's calendar may list coming ones only. */
function datedEvents(known: Known, covered: ReadonlySet<number>, from: number): MacroEvent[] {
  const out = new Map<string, MacroEvent>();
  for (const indicator of INDICATORS) {
    const at = indicator.lag === 'day' && indicator.series !== undefined ? (published(known, indicator)?.at ?? null) : null;
    if (at === null || at < from || covered.has(weekStart(at)) || indicator.release === undefined) continue;
    const event = draft(indicator, at, indicator.release.office);
    out.set(event.event_id, event);
  }
  for (const list of Object.values(known.releases)) {
    for (const release of list) {
      if (release.ts < from || covered.has(weekStart(release.ts))) continue;
      for (const indicator of INDICATORS) {
        if (indicator.release?.office !== release.office || !indicator.release.title.test(release.title)) continue;
        const event = draft(indicator, release.ts, release.office);
        if (!out.has(event.event_id)) out.set(event.event_id, event);
      }
    }
  }
  return [...out.values()];
}

const same = (a: MacroEvent, b: MacroEvent): boolean => (Object.keys(a) as (keyof MacroEvent)[]).every((k) => a[k] === b[k]);

/**
 * What to write to and take out of the stored calendar, given what the sources say at `now`. A figure
 * that was stored as an actual value stays: it is what the market saw.
 */
export function plan(now: number, stored: readonly MacroEvent[], known: Known): { write: MacroEvent[]; remove: string[] } {
  const ours = new Map(stored.filter(isLive).map((e) => [e.event_id, e]));
  const week = known.week === null ? [] : weekEvents(known.week);
  const exported = new Set(week.map((e) => weekStart(e.ts)));
  const covered = new Set(exported);
  for (const e of ours.values()) if (e.source === WEEK_SOURCE) covered.add(weekStart(e.ts));

  const fresh = new Map([...week, ...datedEvents(known, covered, now - FILL_MS)].map((e) => [e.event_id, e]));
  const remove = [...ours.values()]
    .filter((e) => !fresh.has(e.event_id) && (exported.has(weekStart(e.ts)) || (e.ts > now && known.releases[e.source as Office] !== undefined)))
    .map((e) => e.event_id);
  const gone = new Set(remove);

  const all = [...fresh.values(), ...[...ours.values()].filter((e) => !fresh.has(e.event_id) && !gone.has(e.event_id))];
  /** When each period of each series last came out: a later estimate must not fill an earlier event. */
  const latest = new Map<string, number>();
  const estimateOf = (e: MacroEvent): string | null => {
    const indicator = eventIndicator(e);
    return indicator?.series === undefined ? null : `${indicator.series.feed}/${indicator.series.id}/${indicator.series.read}/${periodAt(indicator, e.ts, datesOf(known, indicator)) ?? ''}`;
  };
  for (const e of all) {
    const key = estimateOf(e);
    if (key !== null && e.ts <= now) latest.set(key, Math.max(latest.get(key) ?? 0, e.ts));
  }

  const write: MacroEvent[] = [];
  for (const event of all) {
    const old = ours.get(event.event_id);
    const next = { ...event, actual: event.actual ?? old?.actual ?? null };
    const indicator = eventIndicator(event);
    if (indicator !== null) {
      const due = next.actual === null && event.ts <= now && now - event.ts <= FILL_MS;
      // From its release on, an event keeps the figure that stood before it.
      const stood = old?.previous ?? null;
      next.previous ??= (event.ts <= now ? stood : null) ?? before(known, indicator, event.ts) ?? stood;
      if (due && latest.get(estimateOf(event) ?? '') === event.ts) next.actual = released(known, indicator, event.ts);
    }
    if (old === undefined || !same(next, old)) write.push(next);
  }
  return { write, remove };
}

// -- when to ask -------------------------------------------------------------------------------------

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** After a release its office is asked at these ages until the figure is there, then once a day. */
const STEPS = [2 * SECOND, 25 * SECOND, MINUTE, 2 * MINUTE, 4 * MINUTE, 8 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 16 * HOUR, DAY];

const stepAt = (age: number): number | null => (age >= DAY ? Math.floor(age / DAY) * DAY : (STEPS.findLast((s) => s <= age) ?? null));
const stepAfter = (age: number): number => (age >= DAY ? (Math.floor(age / DAY) + 1) * DAY : (STEPS.find((s) => s > age) ?? DAY));

/** Which offices have to be asked again: a figure from the given time on is wanted of each. */
export function wanted(now: number, events: readonly MacroEvent[]): Map<ValueFeed, number> {
  const out = new Map<ValueFeed, number>();
  for (const e of events) {
    const feed = e.actual === null ? eventIndicator(e)?.series?.feed : undefined;
    const step = feed === undefined || now - e.ts > FILL_MS ? null : stepAt(now - e.ts);
    if (feed !== undefined && step !== null) out.set(feed, Math.max(out.get(feed) ?? 0, e.ts + step));
  }
  return out;
}

/** When {@link wanted} next changes; `null` when no figure is awaited. */
export function wakeAt(now: number, events: readonly MacroEvent[]): number | null {
  let next: number | null = null;
  for (const e of events) {
    if (e.actual !== null || eventIndicator(e)?.series === undefined || now - e.ts > FILL_MS) continue;
    const at = e.ts + stepAfter(now - e.ts);
    if (next === null || at < next) next = at;
  }
  return next;
}

/** Digits shown after the point: the indicator's, otherwise as many as its figures need. */
export function decimalsOf(event: MacroEvent): number {
  const indicator = eventIndicator(event);
  if (indicator !== null) return indicator.decimals;
  const digits = (v: number | null) => (v === null ? 0 : (String(rounded(v, 4)).split('.')[1]?.length ?? 0));
  return Math.max(event.unit === '%' ? 1 : 0, digits(event.actual), digits(event.forecast), digits(event.previous));
}
