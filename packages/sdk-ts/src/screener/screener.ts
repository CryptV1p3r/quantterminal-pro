/**
 * Runs screener plans compiled by the Rust core (`screenerCompile` in
 * `@quantterminal/quant-wasm` or `@quantterminal/quant-node`) on a lake engine: DuckDB-WASM in
 * the browser or native DuckDB in Node. The Python SDK (`quantterminal.screener`) resolves the
 * same parameters the same way.
 *
 * A plan is parameterized SQL over the lake's tables. Text and integer parameters are bound as
 * compiled; session parameters (the US pre-market of the latest intraday bar) are resolved here
 * in the session's time zone and bound as epoch milliseconds. No user text ever becomes SQL.
 */

import { MARKET_DATA_DDL } from '../market/market.ts';
import type { LakeEngine, SqlRow } from '../lake/engine.ts';
import type { SqlValue } from '../lake/sql.ts';
import { localToUtcMs, parseClock } from '../sessions/sessions.ts';

export type ScreenParam =
  | { kind: 'text'; name: string; value: string }
  | { kind: 'integer'; name: string; value: number }
  | { kind: 'session_start'; session: string }
  | { kind: 'session_end'; session: string }
  | { kind: 'previous_close'; session: string };

export interface ScreenSession {
  id: string;
  time_zone: string;
  start: string;
  end: string;
  previous_close: string;
  weekdays: number[];
  anchor_sql: string;
  anchor_params: ScreenParam[];
}

/** What running a plan needs (a subset of the compiler's `ScreenerPlan`). */
export interface RunnablePlan {
  sql: string;
  params: ScreenParam[];
  sessions: ScreenSession[];
  tables: string[];
}

export interface SessionTimes {
  start_ms: number;
  end_ms: number;
  previous_close_ms: number;
}

export interface ScreenRun {
  /** One row per match: `symbol`, `venue`, `asset_class`, `ts_ms` and the metric columns. */
  rows: SqlRow[];
  /** Values bound to `$1, $2, ...`. */
  params: SqlValue[];
  /** Time of the scan alone, milliseconds. */
  elapsedMs: number;
}

const DAY_MS = 86_400_000;

function civil(ms: number): [number, number, number] {
  const d = new Date(ms);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
}

function weekday(ms: number): number {
  const w = new Date(ms).getUTCDay();
  return w === 0 ? 7 : w;
}

/** Local midnight (as a UTC civil day number in ms) of `instantMs` in `timeZone`. */
function localDay(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(instantMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'));
}

/** The latest occurrence of `session` that started at or before `anchorMs`, and the regular
 * close on the weekday before it. */
export function sessionTimes(session: ScreenSession, anchorMs: number): SessionTimes {
  const tz = session.time_zone;
  const [start, end, close] = [session.start, session.end, session.previous_close].map(parseClock) as [number, number, number];
  const at = (day: number, minutes: number) => localToUtcMs(...civil(day), minutes, tz);
  let day = localDay(anchorMs, tz);
  let found = false;
  for (let k = 0; k < 14; k++, day -= DAY_MS) {
    if (session.weekdays.includes(weekday(day)) && at(day, start) <= anchorMs) {
      found = true;
      break;
    }
  }
  if (!found) throw new Error(`session ${session.id} has no occurrence in the two weeks before`);
  let previous = day - DAY_MS;
  while (!session.weekdays.includes(weekday(previous))) previous -= DAY_MS;
  return { start_ms: at(day, start), end_ms: at(day, end), previous_close_ms: at(previous, close) };
}

function value(p: ScreenParam, times: ReadonlyMap<string, SessionTimes>): SqlValue {
  if (p.kind === 'text' || p.kind === 'integer') return p.value;
  const t = times.get(p.session);
  if (t === undefined) throw new Error(`plan has no session ${p.session}`);
  return p.kind === 'session_start' ? t.start_ms : p.kind === 'session_end' ? t.end_ms : t.previous_close_ms;
}

function toMs(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Values for the plan's parameters (session anchors from the lake; `nowMs` when it has no
 * intraday bars). */
export async function resolveScreenParams(engine: LakeEngine, plan: RunnablePlan, nowMs: number = Date.now()): Promise<SqlValue[]> {
  const times = new Map<string, SessionTimes>();
  for (const s of plan.sessions) {
    const rows = await engine.query(s.anchor_sql, s.anchor_params.map((p) => value(p, times)));
    const anchor = toMs(rows[0] === undefined ? null : Object.values(rows[0])[0]) ?? nowMs;
    times.set(s.id, sessionTimes(s, anchor));
  }
  return plan.params.map((p) => value(p, times));
}

/** Creates the market reference tables a plan joins when they are missing (empty tables
 * simply match nothing). */
export async function ensureScreenTables(engine: LakeEngine, tables: readonly string[]): Promise<void> {
  const existing = new Set((await engine.query('SELECT table_name FROM duckdb_tables()')).map((r) => String(r.table_name)));
  if (tables.every((t) => existing.has(t))) return;
  for (const statement of MARKET_DATA_DDL.split(';')) {
    if (statement.trim() !== '') await engine.query(statement);
  }
}

/** Plain JSON values: DuckDB BIGINT comes back as `bigint`. */
function plainRow(row: SqlRow): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === 'bigint' ? Number(v) : v;
  return out;
}

/** Runs a compiled plan. */
export async function runScreen(engine: LakeEngine, plan: RunnablePlan, options: { nowMs?: number } = {}): Promise<ScreenRun> {
  await ensureScreenTables(engine, plan.tables);
  const params = await resolveScreenParams(engine, plan, options.nowMs);
  const began = performance.now();
  const rows = await engine.query(plan.sql, params);
  const elapsedMs = performance.now() - began;
  return { rows: rows.map(plainRow), params, elapsedMs };
}
