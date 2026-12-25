/**
 * Reads what the calendar's sources send into three shapes: the week's events, release dates, and
 * published figures by period. The app's server runs these before it hands an answer on, so a source
 * that sends something else is an error there and never a wrong number here.
 */

import { zonedTime } from '../shell/zonedTime.ts';
import type { Office } from './sources.ts';

/** A figure and what it is for: `2026-11`, `2026-Q3`, or a day for a rate decision. */
export interface Point {
  period: string;
  value: number;
}

/** What a source has published of one series, oldest first. */
export interface Published {
  points: Point[];
  /** When the source last changed it, epoch ms; `null` when it does not say. */
  at: number | null;
}

/** An entry of an office's release calendar. */
export interface Release {
  office: Office;
  title: string;
  /** Epoch ms. */
  ts: number;
  /** The period its figures are for, when the calendar says so. */
  period: string | null;
}

/** An event of the week, as the export has it. */
export interface WeekRow {
  country: string;
  title: string;
  ts: number;
  impact: 1 | 2 | 3;
  holiday: boolean;
  forecast: string;
  previous: string;
}

export class SourceError extends Error {}

const refuse = (what: string): never => {
  throw new SourceError(what);
};

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);

function json(body: string, what: string): unknown {
  try {
    return JSON.parse(body.replace(/^\uFEFF/, ''));
  } catch {
    return refuse(`sent something other than ${what}`);
  }
}

// -- periods ---------------------------------------------------------------------------------------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const QUARTERS = ['first', 'second', 'third', 'fourth'];

const month = (year: number, index: number): string => `${year}-${String(index + 1).padStart(2, '0')}`;
const monthOf = (name: string): number => MONTHS.indexOf(name.slice(0, 3).toLowerCase());

/** `November 2026`, `Q3/2026`, `Third Quarter 2026` and `October to December 2026` as a period; `null` for anything else. */
export function parsePeriod(words: string): string | null {
  const quarter = /\bQ([1-4])\s*[/ ]\s*(\d{4})/i.exec(words);
  if (quarter !== null) return `${quarter[2]}-Q${quarter[1]}`;
  const spelled = /\b(first|second|third|fourth) quarter (?:of )?(\d{4})/i.exec(words);
  if (spelled !== null) return `${spelled[2]}-Q${QUARTERS.indexOf((spelled[1] ?? '').toLowerCase()) + 1}`;
  const span = /\b([A-Z][a-z]+)(?: \d{4})? to ([A-Z][a-z]+) (\d{4})/.exec(words);
  if (span !== null) {
    const [from, to] = [monthOf(span[1] ?? ''), monthOf(span[2] ?? '')];
    return from >= 0 && to >= 0 && to - from === 2 && to % 3 === 2 ? `${span[3]}-Q${(to + 1) / 3}` : null;
  }
  const single = /\b([A-Z][a-z]{2,8})\.? (\d{4})/.exec(words);
  const index = single === null ? -1 : monthOf(single[1] ?? '');
  return single === null || index < 0 ? null : month(Number(single[2]), index);
}

/** The period `steps` before `period`: months for a month, quarters for a quarter. */
export function periodBefore(period: string, steps: number): string | null {
  const m = /^(\d{4})-(Q?)(\d{1,2})$/.exec(period);
  if (m === null) return null;
  const size = m[2] === 'Q' ? 4 : 12;
  const at = Number(m[1]) * size + Number(m[3]) - 1 - steps;
  const [year, index] = [Math.floor(at / size), ((at % size) + size) % size];
  return m[2] === 'Q' ? `${year}-Q${index + 1}` : month(year, index);
}

const inOrder = (points: Point[]): Point[] => points.sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0));

// -- the week --------------------------------------------------------------------------------------

/** The export names a currency; the calendar shows whose release it is. */
const COUNTRIES: Record<string, string> = { USD: 'US', EUR: 'EU', GBP: 'UK', JPY: 'JP', AUD: 'AU', NZD: 'NZ', CAD: 'CA', CHF: 'CH', CNY: 'CN' };
/** Releases of a euro member carry its name in the title. */
const MEMBERS: Record<string, string> = { German: 'DE', French: 'FR', Italian: 'IT', Spanish: 'ES' };
const IMPACT: Record<string, 1 | 2 | 3> = { Low: 1, Medium: 2, High: 3, Holiday: 1 };

/** Forex Factory's weekly export: this week's events with forecasts and previous figures, without actual ones. */
export function parseWeek(body: string): WeekRow[] {
  const rows = list(json(body, 'a calendar')).map((raw): WeekRow => {
    const e = record(raw);
    const [ts, currency, impact] = [Date.parse(text(e.date)), text(e.country), text(e.impact)];
    let title = text(e.title).trim();
    if (!Number.isFinite(ts) || title === '' || currency === '') return refuse('sent a calendar without dates');
    const member = currency === 'EUR' ? (/^(German|French|Italian|Spanish) /.exec(title)?.[1] ?? null) : null;
    if (member !== null) title = title.slice(member.length + 1);
    const country = member === null ? (COUNTRIES[currency] ?? (/^[A-Z]{3}$/.test(currency) ? currency : 'WW')) : (MEMBERS[member] ?? 'EU');
    return { country, title, ts, impact: IMPACT[impact] ?? 1, holiday: impact === 'Holiday', forecast: text(e.forecast).trim(), previous: text(e.previous).trim() };
  });
  return rows.length === 0 ? refuse('sent an empty calendar') : rows;
}

// -- figures ---------------------------------------------------------------------------------------

/** The BLS time series API. `M13` is a year's average, `-` a month that was never surveyed. */
export function parseBls(body: string): Record<string, Published> {
  const answer = record(json(body, 'time series'));
  const out: Record<string, Published> = {};
  for (const raw of list(record(answer.Results).series)) {
    const series = record(raw);
    const points = list(series.data).flatMap((p): Point[] => {
      const { year, period, value } = record(p);
      const [kind, number] = [text(period)[0], Number(text(period).slice(1))];
      const figure = Number.parseFloat(text(value).replaceAll(',', ''));
      if (!Number.isFinite(figure) || !/^\d{4}$/.test(text(year))) return [];
      if (kind === 'M' && number >= 1 && number <= 12) return [{ period: month(Number(year), number - 1), value: figure }];
      return kind === 'Q' && number >= 1 && number <= 4 ? [{ period: `${text(year)}-Q${number}`, value: figure }] : [];
    });
    if (points.length > 0) out[text(series.seriesID)] = { points: inOrder(points), at: null };
  }
  if (Object.keys(out).length === 0) {
    const reason = text(list(answer.message)[0]);
    refuse(/daily threshold/i.test(reason) ? 'answers no more requests from this connection today' : reason === '' ? 'sent no time series' : `answered: ${reason}`);
  }
  return out;
}

/** Lines `CODE,2026M11,"1,234.5"` of a national accounts file that was last changed `at`. */
export function parseBea(body: string, at: number | null): Record<string, Published> {
  const out: Record<string, Published> = {};
  for (const line of body.split(/\r?\n/)) {
    const m = /^([A-Z0-9]+),(\d{4})(?:M(\d{2})|Q([1-4])),"?(-?[\d,.]+)"?$/.exec(line);
    if (m === null) continue;
    const value = Number((m[5] ?? '').replaceAll(',', ''));
    if (!Number.isFinite(value)) continue;
    (out[m[1] ?? ''] ??= { points: [], at }).points.push({ period: m[3] === undefined ? `${m[2]}-Q${m[4]}` : `${m[2]}-${m[3]}`, value });
  }
  for (const series of Object.values(out)) inOrder(series.points);
  return Object.keys(out).length === 0 ? refuse('sent no national accounts') : out;
}

const plain = (html: string): string =>
  html
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&#39;|&rsquo;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

const element = (xml: string, name: string): string => new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? '';

/** Sentences of the Census Bureau's feed that state a level, and the unit it is brought to. */
const CENSUS_LEVELS: Record<string, { now: RegExp; before: RegExp; sign: 1 | -1 }> = {
  home_sales: { now: /annual rate of ([\d,]+)/, before: /estimate of ([\d,]+)/, sign: 1 },
  housing_starts: { now: /annual rate of ([\d,]+)/, before: /estimate of ([\d,]+)/, sign: 1 },
  intl_trade: { now: /to \$([\d.,]+) billion/, before: /from \$([\d.,]+) billion/, sign: -1 },
  adv_intl_trade: { now: /to \$([\d.,]+) billion/, before: /from \$([\d.,]+) billion/, sign: -1 },
};

/**
 * The Census Bureau's feed of economic indicators: the latest change of each (`retail_sales`), and
 * the level (`home_sales:level`) where its sentence states one. The trade figures are deficits.
 */
export function parseCensus(body: string): Record<string, Published> {
  const out: Record<string, Published> = {};
  for (const item of body.split('<item>').slice(1)) {
    const id = plain(element(item, 'guid'));
    const at = Date.parse(plain(element(item, 'pubDate')));
    const words = plain(plain(element(item, 'description')));
    if (id === '' || !Number.isFinite(at)) continue;
    // `November 2026: -1.6° % Change October 2026 (r): +0.1° % Change`: the marks say how sure a figure is.
    const changes = [...words.matchAll(/([A-Z][a-z]+ \d{4}|\d(?:st|nd|rd|th) Qtr \d{4})(?: \(r\))?: ([+-]?\d+(?:\.\d+)?)[^\d\s]? ?%/g)].flatMap((m): Point[] => {
      const period = parsePeriod(m[1] ?? '');
      return period === null ? [] : [{ period, value: Number(m[2]) }];
    });
    if (changes.length > 0) out[id] = { points: inOrder(changes), at };
    const level = CENSUS_LEVELS[id];
    const latest = changes[changes.length - 1];
    if (level === undefined || latest === undefined) continue;
    if (id.endsWith('intl_trade') && !/deficit/i.test(words)) continue;
    const read = (pattern: RegExp) => Number((pattern.exec(words)?.[1] ?? '').replaceAll(',', '').replace(/\.$/, '') || Number.NaN) * level.sign;
    const before = periodBefore(latest.period, 1);
    const points = [
      { period: before ?? '', value: read(level.before) },
      { period: latest.period, value: read(level.now) },
    ].filter((p) => p.period !== '' && Number.isFinite(p.value));
    if (points.some((p) => p.period === latest.period)) out[`${id}:level`] = { points, at };
  }
  return Object.keys(out).length === 0 ? refuse('sent no indicators') : out;
}

/** A JSON-stat answer of Eurostat whose query leaves one figure per period. */
export function parseEurostat(body: string): Published {
  const answer = record(json(body, 'statistics'));
  const [ids, sizes] = [list(answer.id).map(text), list(answer.size).map(Number)];
  const time = ids.indexOf('time');
  if (time < 0 || sizes.some((n, i) => i !== time && n !== 1)) return refuse('sent more than one series');
  const index = record(record(record(record(answer.dimension).time).category).index);
  const values = record(answer.value);
  const points = Object.entries(index).flatMap(([period, at]): Point[] => {
    const value = values[String(at)];
    return typeof value === 'number' ? [{ period, value }] : [];
  });
  const updated = Date.parse(text(answer.updated).replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return points.length === 0 ? refuse('sent no figures') : { points: inOrder(points), at: Number.isFinite(updated) ? updated : null };
}

/** The data of an ONS time series page. Its dates are days: a release is out from 07:00 on that day. */
export function parseOns(body: string): Published {
  const answer = record(json(body, 'a time series'));
  const quarterly = list(answer.months).length === 0;
  const points = list(quarterly ? answer.quarters : answer.months).flatMap((raw): Point[] => {
    const p = record(raw);
    const value = Number.parseFloat(text(p.value));
    const [year = '', part = ''] = text(p.date).split(' ');
    if (!Number.isFinite(value) || !/^\d{4}$/.test(year)) return [];
    if (quarterly) return /^Q[1-4]$/.test(part) ? [{ period: `${year}-${part}`, value }] : [];
    const index = monthOf(part);
    return index < 0 ? [] : [{ period: month(Number(year), index), value }];
  });
  const released = Date.parse(text(record(answer.description).releaseDate));
  return points.length === 0 ? refuse('sent no figures') : { points: inOrder(points).slice(-40), at: Number.isFinite(released) ? released : null };
}

/** Vectors of Statistics Canada. The time of the newest point is when it was released. */
export function parseStatcan(body: string): Record<string, Published> {
  const out: Record<string, Published> = {};
  for (const raw of list(json(body, 'vectors'))) {
    const series = record(record(raw).object);
    const rows = list(series.vectorDataPoint).map(record);
    const quarterly = rows.some((p) => p.frequencyCode === 9);
    const points = rows.flatMap((p): Point[] => {
      const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(text(p.refPer));
      if (m === null || typeof p.value !== 'number') return [];
      return [{ period: quarterly ? `${m[1]}-Q${Math.floor((Number(m[2]) - 1) / 3) + 1}` : `${m[1]}-${m[2]}`, value: p.value }];
    });
    if (points.length > 0) out[String(series.vectorId as number)] = { points: inOrder(points), at: zonedTime(text(rows[rows.length - 1]?.releaseTime), 'America/Toronto') };
  }
  return Object.keys(out).length === 0 ? refuse('sent no vectors') : out;
}

/** `4-1/4`, `4 1/4` or `4` as a number. */
function mixed(words: string): number {
  const m = /^(\d+)(?:[-\s](\d)\/(\d))?$/.exec(words.trim());
  return m === null ? Number.NaN : Number(m[1]) + (m[2] === undefined ? 0 : Number(m[2]) / Number(m[3]));
}

/** The upper end of the target range in an FOMC statement of `day`, as traders quote the Fed's rate. */
export function parseFedStatement(html: string, day: string): Record<string, Published> {
  const words = plain(html).replace(/[‑–—]/g, '-');
  const m = /target range for the federal funds rate[^.]{0,80}? (?:at|to) (\d[\d/\s-]*?) to (\d[\d/\s-]*?) percent/.exec(words);
  const value = mixed(m?.[2] ?? '');
  return Number.isFinite(value) ? { 'fed-funds': { points: [{ period: day, value }], at: zonedTime(`${day}T14:00`, 'America/New_York') } } : refuse('sent a statement without a target range');
}

/** The deposit and the main refinancing rate in an ECB decision of `day`. */
export function parseEcbDecision(html: string, day: string): Record<string, Published> {
  const m = /deposit facility, the main refinancing operations and the marginal lending facility will [^%]{0,60}?(\d+(?:\.\d+)?)%, (\d+(?:\.\d+)?)% and \d/.exec(plain(html));
  if (m === null) return refuse('sent a decision without its rates');
  const at = zonedTime(`${day}T14:15`, 'Europe/Berlin');
  return { 'ecb-deposit': { points: [{ period: day, value: Number(m[1]) }], at }, 'ecb-refinancing': { points: [{ period: day, value: Number(m[2]) }], at } };
}

// -- release dates ---------------------------------------------------------------------------------

/** The cells of every table row of a page, as text. */
export function tableRows(html: string): string[][] {
  return html
    .split(/<tr\b/i)
    .slice(1)
    .map((row) =>
      (row.split(/<\/tr>/i)[0] ?? '')
        .split(/<t[dh]\b/i)
        .slice(1)
        .map((cell) => plain(cell.slice(cell.indexOf('>') + 1))),
    );
}

/** `January 7, 2027` (a weekday may stand before it) and `8:30 AM` in an American zone. */
function american(date: string, clock: string): number | null {
  const [d, t] = [/([A-Z][a-z]+) (\d{1,2}), (\d{4})/.exec(date), /^(\d{1,2}):(\d{2}) ?([ap])\.?m/i.exec(clock)];
  const index = monthOf(d?.[1] ?? '');
  if (d === null || t === null || index < 0) return null;
  const hour = (Number(t[1]) % 12) + ((t[3] ?? '').toLowerCase() === 'p' ? 12 : 0);
  return zonedTime(`${month(Number(d[3]), index)}-${(d[2] ?? '').padStart(2, '0')}T${String(hour).padStart(2, '0')}:${t[2]}`, 'America/New_York');
}

const releases = (office: Office, rows: (Omit<Release, 'office'> | null)[]): Release[] => {
  const known = rows.flatMap((r) => (r === null ? [] : [{ office, ...r }]));
  return known.length === 0 ? refuse('sent no release dates') : known;
};

/** The Census Bureau's list of releases: name, date, time, period. */
export const parseCensusDates = (html: string): Release[] =>
  releases(
    'census',
    tableRows(html).map(([title = '', date = '', clock = '', period = '']) => {
      const ts = american(date, clock);
      return ts === null || title === '' ? null : { title, ts, period: parsePeriod(period) };
    }),
  );

export const parseBeaDates = (body: string): Release[] =>
  releases(
    'bea',
    Object.entries(record(json(body, 'release dates'))).flatMap(([title, entry]) =>
      list(record(entry).release_dates).map((date) => {
        const ts = Date.parse(text(date));
        return Number.isFinite(ts) ? { title, ts, period: null } : null;
      }),
    ),
  );

/** The Fed's calendar, of which only what moves markets is kept: decisions, press conferences, minutes and the Beige Book. */
export const parseFedDates = (body: string): Release[] =>
  releases(
    'fed',
    list(record(json(body, 'a calendar')).events).map((raw) => {
      const e = record(raw);
      const title = text(e.title).trim();
      const day = /(\d{1,2})\s*$/.exec(text(e.days))?.[1];
      const at = /^(\d{4})-(\d{2})$/.exec(text(e.month));
      if (day === undefined || at === null || !/^(FOMC (Meeting|Minutes|Press Conference)|Beige Book)$/.test(title)) return null;
      const ts = american(`${MONTHS[Number(at[2]) - 1]?.replace(/^./, (c) => c.toUpperCase())} ${day}, ${at[1]}`, text(e.time));
      return ts === null ? null : { title, ts, period: null };
    }),
  );

/** Days on which the ECB decides on rates: the second day of its monetary policy meetings, 14:15 in Frankfurt. */
export const parseEcbDates = (html: string): Release[] =>
  releases(
    'ecb',
    html
      .split(/<dt\b/i)
      .slice(1)
      .map((entry) => {
        const words = plain(entry.slice(entry.indexOf('>') + 1));
        const m = /^(\d{2})\/(\d{2})\/(\d{4}) .*monetary policy meeting.*press conference/i.exec(words);
        const ts = m === null || /non-monetary/i.test(words) ? null : zonedTime(`${m[3]}-${m[2]}-${m[1]}T14:15`, 'Europe/Berlin');
        return ts === null ? null : { title: 'Monetary policy decision', ts, period: null };
      }),
  );

/** Eurostat's euro indicators, which come out at 11:00 in Brussels (its calendar marks that hour as UTC). */
export const parseEurostatDates = (body: string): Release[] =>
  releases(
    'eurostat',
    list(json(body, 'release dates')).map((raw) => {
      const e = record(raw);
      const day = /^\d{4}-\d{2}-\d{2}/.exec(text(e.start))?.[0];
      const ts = e.euroind !== true || day === undefined ? null : zonedTime(`${day}T11:00`, 'Europe/Brussels');
      return ts === null ? null : { title: text(e.title).trim(), ts, period: parsePeriod(text(e.period)) };
    }),
  );

export const parseOnsDates = (body: string): Release[] =>
  releases(
    'ons',
    list(record(json(body, 'release dates')).releases).map((raw) => {
      const e = record(record(raw).description);
      const ts = Date.parse(text(e.release_date));
      const title = text(e.title).trim();
      return !Number.isFinite(ts) || e.cancelled === true || /time ?series$/i.test(title) ? null : { title, ts, period: parsePeriod(title.slice(title.indexOf(':') + 1)) };
    }),
  );

/** Statistics Canada's key indicators, which come out at 08:30 in Ottawa (the file gives an order, not a time). */
export const parseStatcanDates = (body: string): Release[] =>
  releases(
    'statcan',
    list(json(body, 'release dates')).map((raw) => {
      const e = record(raw);
      const ts = zonedTime(`${text(e.date).slice(0, 10)}T08:30`, 'America/Toronto');
      return ts === null ? null : { title: text(e.title).trim(), ts, period: parsePeriod(text(e.description)) };
    }),
  );
