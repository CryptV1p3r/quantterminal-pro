/**
 * Screener scans as continuous background alerts in the browser. An alert keeps the English
 * query and the compiler options only (never SQL): each scan compiles the query again with the
 * Rust core and runs the plan on the browser lake, then compares the matches with the previous
 * scan. With `enter` an alert fires for symbols that entered the result (the first scan reports
 * every match), with `every` on each scan that matches anything. A failed scan reports its error
 * once, and the next good scan reports the recovery. The OMS server runs the same alerts
 * without a browser (`POST /v1/alerts`), with the same rules.
 */

import type { ScreenerColumn, ScreenerUnit } from '@quantterminal/quant-wasm';
import type { SqlRow } from '@quantterminal/sdk';

export const ALERTS_KEY = 'quantterminal.screener-alerts.v1';
export const MIN_INTERVAL_S = 5;
export const DEFAULT_INTERVAL_S = 60;
export const MAX_ALERTS = 50;
/** Rows an event keeps (the count says how many there were). */
export const MAX_EVENT_ROWS = 50;

export type AlertTrigger = 'enter' | 'every';

export interface ScreenOptions {
  timeframe?: string;
  intraday_timeframe?: string;
}

/** What is stored for an alert: the question, not the SQL. */
export interface LocalAlert {
  id: string;
  name: string;
  query: string;
  options: ScreenOptions;
  trigger: AlertTrigger;
  intervalS: number;
  enabled: boolean;
  createdAt: number;
}

/** What the scans of an alert have found so far (kept in memory). */
export interface AlertState {
  lastRunAt: number | null;
  lastMatches: number | null;
  lastElapsedMs: number | null;
  lastError: string | null;
  /** `symbol@venue` of the last good scan's matches (`null` before the first). */
  matched: readonly string[] | null;
}

export const NEW_STATE: AlertState = { lastRunAt: null, lastMatches: null, lastElapsedMs: null, lastError: null, matched: null };

export interface LocalAlertEvent {
  seq: number;
  alertId: string;
  name: string;
  query: string;
  kind: 'triggered' | 'error' | 'recovered';
  ts: number;
  matches: number;
  /** Rows that entered (with `every`: every match), at most {@link MAX_EVENT_ROWS}. */
  entered: SqlRow[];
  enteredCount: number;
  left: string[];
  leftCount: number;
  elapsedMs: number | null;
  error: string | null;
}

/** One scan: the result rows, or why there are none. */
export type ScanOutcome = { rows: readonly SqlRow[]; elapsedMs: number } | { error: string };

const TIMEFRAME = /^[0-9]{1,4}[smhdwM]$/;

/** A row's `symbol@venue`. */
export const matchKey = (row: SqlRow) => `${String(row.symbol)}@${String(row.venue)}`;

function cleanOptions(raw: unknown): ScreenOptions {
  const out: ScreenOptions = {};
  if (typeof raw !== 'object' || raw === null) return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.timeframe === 'string' && TIMEFRAME.test(r.timeframe)) out.timeframe = r.timeframe;
  if (typeof r.intraday_timeframe === 'string' && TIMEFRAME.test(r.intraday_timeframe)) out.intraday_timeframe = r.intraday_timeframe;
  return out;
}

/** An alert from the panel's fields; throws for a bad interval or an empty query. */
export function newAlert(
  fields: { name?: string; query: string; options: ScreenOptions; trigger: AlertTrigger; intervalS: number },
  id: string,
  now: number,
): LocalAlert {
  const query = fields.query.trim();
  if (query === '') throw new Error('the alert needs a query');
  if (query.length > 1000) throw new Error('the query is longer than 1,000 characters');
  if (!(Number.isFinite(fields.intervalS) && fields.intervalS >= MIN_INTERVAL_S)) {
    throw new Error(`scan at most every ${MIN_INTERVAL_S} seconds`);
  }
  const name = (fields.name ?? '').trim() || (query.length > 60 ? `${query.slice(0, 57)}…` : query);
  return { id, name, query, options: cleanOptions(fields.options), trigger: fields.trigger, intervalS: fields.intervalS, enabled: true, createdAt: now };
}

/** Alerts read back from storage, dropping anything malformed. */
export function readAlerts(text: string | null): LocalAlert[] {
  if (text === null) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: LocalAlert[] = [];
  const ids = new Set<string>();
  for (const item of raw.slice(0, MAX_ALERTS)) {
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== 'string' || ids.has(r.id) || typeof r.query !== 'string' || typeof r.name !== 'string') continue;
    try {
      const alert = newAlert(
        {
          name: r.name,
          query: r.query,
          options: cleanOptions(r.options),
          trigger: r.trigger === 'every' ? 'every' : 'enter',
          intervalS: typeof r.intervalS === 'number' ? r.intervalS : DEFAULT_INTERVAL_S,
        },
        r.id,
        typeof r.createdAt === 'number' ? r.createdAt : 0,
      );
      ids.add(alert.id);
      out.push({ ...alert, enabled: r.enabled !== false });
    } catch {
      continue;
    }
  }
  return out;
}

/** Enabled alerts whose next scan is due at `now`. */
export function dueAlerts(alerts: readonly LocalAlert[], states: ReadonlyMap<string, AlertState>, now: number): LocalAlert[] {
  return alerts.filter((a) => {
    if (!a.enabled) return false;
    const last = states.get(a.id)?.lastRunAt ?? null;
    return last === null || now - last >= a.intervalS * 1000;
  });
}

/** The alert's state after a scan, and the event the scan raises (if any). */
export function recordScan(
  alert: LocalAlert,
  state: AlertState,
  outcome: ScanOutcome,
  now: number,
  seq: number,
): { state: AlertState; event: LocalAlertEvent | null } {
  const base = { seq, alertId: alert.id, name: alert.name, query: alert.query, ts: now, entered: [], enteredCount: 0, left: [], leftCount: 0 };
  if ('error' in outcome) {
    const event: LocalAlertEvent | null =
      outcome.error === state.lastError ? null : { ...base, kind: 'error', matches: state.lastMatches ?? 0, elapsedMs: null, error: outcome.error };
    return { state: { ...state, lastRunAt: now, lastError: outcome.error }, event };
  }
  const keyed = new Map<string, SqlRow>();
  for (const row of outcome.rows) keyed.set(matchKey(row), row);
  const previous = new Set(state.matched ?? []);
  const entered = [...keyed].filter(([key]) => !previous.has(key)).map(([, row]) => row);
  const left = [...previous].filter((key) => !keyed.has(key)).sort();
  const reported = alert.trigger === 'enter' ? entered : [...keyed.values()];
  const next: AlertState = { lastRunAt: now, lastMatches: keyed.size, lastElapsedMs: outcome.elapsedMs, lastError: null, matched: [...keyed.keys()] };
  const fields = {
    ...base,
    matches: keyed.size,
    entered: reported.slice(0, MAX_EVENT_ROWS),
    enteredCount: reported.length,
    left: left.slice(0, MAX_EVENT_ROWS),
    leftCount: left.length,
    elapsedMs: outcome.elapsedMs,
    error: null,
  };
  if (reported.length > 0) return { state: next, event: { ...fields, kind: 'triggered' } };
  if (state.lastError !== null) return { state: next, event: { ...fields, kind: 'recovered' } };
  return { state: next, event: null };
}

/** One line for an event, as the toast and the log show it. */
export function eventText(event: LocalAlertEvent): string {
  if (event.kind === 'error') return `${event.name}: scan failed: ${event.error ?? ''}`;
  if (event.kind === 'recovered') return `${event.name}: scanning again (${event.matches} matches)`;
  const symbols = event.entered.map((r) => String(r.symbol));
  const shown = symbols.slice(0, 5).join(', ');
  const more = event.enteredCount > 5 ? ` and ${event.enteredCount - 5} more` : '';
  return `${event.name}: ${shown}${more}`;
}

const trim = (x: number, digits: number) => x.toLocaleString('en-US', { maximumFractionDigits: digits });

function big(x: number): string {
  const a = Math.abs(x);
  if (a >= 1e12) return `${trim(x / 1e12, 2)}T`;
  if (a >= 1e9) return `${trim(x / 1e9, 2)}B`;
  if (a >= 1e6) return `${trim(x / 1e6, 2)}M`;
  if (a >= 1e4) return `${trim(x / 1e3, 1)}k`;
  return trim(x, 2);
}

/** A metric value in its unit. */
export function formatValue(value: unknown, unit: ScreenerUnit): string {
  if (value === null || value === undefined) return '–';
  const x = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(x)) return String(value);
  switch (unit) {
    case 'percent':
      return `${trim(x, 2)}%`;
    case 'fraction':
      return `${trim(x * 100, 4)}%`;
    case 'multiple':
      return `${trim(x, 2)}×`;
    case 'money':
      return `$${big(x)}`;
    case 'quantity':
      return big(x);
    case 'index':
      return trim(x, 2);
    case 'price':
      return trim(x, Math.abs(x) >= 1000 ? 2 : Math.abs(x) >= 1 ? 4 : 8);
  }
}

/** Value cells of a result row, in the plan's column order. */
export const rowValues = (row: SqlRow, columns: readonly ScreenerColumn[]) => columns.map((c) => formatValue(row[c.name], c.unit));

/** The query split around a compile error's character span (code points, not UTF-16 units). */
export function splitAtSpan(query: string, start: number, end: number): [string, string, string] {
  const chars = Array.from(query);
  const s = Math.min(Math.max(0, start), chars.length);
  const e = Math.min(Math.max(s, end), chars.length);
  return [chars.slice(0, s).join(''), chars.slice(s, e).join(''), chars.slice(e).join('')];
}
