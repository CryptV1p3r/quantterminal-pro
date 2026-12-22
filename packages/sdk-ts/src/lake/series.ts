/**
 * Bar series of the lake: what it holds, read without loading the bars (`barSeriesSql`), and one
 * series read column by column (`seriesColumnsSql`), which is several times faster than row by
 * row for the hundreds of thousands of bars a 1-minute series collects.
 */

import { ASSET_CLASSES, type AssetClass, type NormalizedBar } from '../primitives.ts';
import { TABLE_CONTRACTS } from '../schema/columns.ts';
import type { SqlRow } from './engine.ts';

const DAY_MS = 86_400_000;
const TABLE = TABLE_CONTRACTS.NormalizedBar.table;

/** The day up to the newest bar: the bars that opened less than 24 hours before it. */
export interface DaySummary {
  low: number;
  high: number;
  volume: number;
  /** Traded value: the quote volume of each bar, or volume times close where none was reported. */
  traded: number;
  /** Close of the last bar before the day (the previous bar on daily and longer timeframes). */
  referenceClose: number | null;
}

/** One `(symbol, venue, timeframe)` of the lake. */
export interface BarSeriesSummary {
  symbol: string;
  venue: string;
  timeframe: string;
  assetClass: AssetClass;
  bars: number;
  /** `ts_open` of the first and the newest bar. */
  firstMs: number;
  lastMs: number;
  firstOpen: number;
  lastClose: number;
  day: DaySummary;
}

/** One row per series passing `predicate`, in primary key order. */
export function barSeriesSql(predicate = ''): string {
  const where = predicate ? ` WHERE ${predicate}` : '';
  const inDay = 'b.ts_open > s.last_open - INTERVAL 1 DAY';
  return `
    WITH s AS (
      SELECT symbol, venue, timeframe, arg_max(asset_class, ts_open) AS asset_class, count(*) AS bars,
             min(ts_open) AS first_ts, max(ts_open) AS last_open,
             arg_min(open, ts_open) AS first_open, arg_max(close, ts_open) AS last_close
      FROM ${TABLE}${where}
      GROUP BY symbol, venue, timeframe
    ), d AS (
      SELECT s.symbol, s.venue, s.timeframe,
             min(b.low) FILTER (WHERE ${inDay}) AS day_low,
             max(b.high) FILTER (WHERE ${inDay}) AS day_high,
             sum(b.volume) FILTER (WHERE ${inDay}) AS day_volume,
             sum(CASE WHEN b.quote_volume > 0 THEN b.quote_volume ELSE b.volume * b.close END) FILTER (WHERE ${inDay}) AS day_traded,
             arg_max(b.close, b.ts_open) FILTER (WHERE NOT (${inDay})) AS reference_close
      FROM s JOIN ${TABLE} b USING (symbol, venue, timeframe)
      GROUP BY s.symbol, s.venue, s.timeframe
    )
    SELECT symbol, venue, timeframe, asset_class, CAST(bars AS DOUBLE) AS bars,
           CAST(epoch_ms(first_ts) AS DOUBLE) AS first_ms, CAST(epoch_ms(last_open) AS DOUBLE) AS last_ms,
           first_open, last_close, day_low, day_high, day_volume, day_traded, reference_close
    FROM s JOIN d USING (symbol, venue, timeframe)
    ORDER BY symbol, venue, timeframe`;
}

function text(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new TypeError(`expected text in ${column}, got ${String(value)}`);
  return value;
}

function real(row: SqlRow, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') throw new TypeError(`expected a number in ${column}, got ${String(value)}`);
  return value;
}

function assetClass(value: unknown): AssetClass {
  const known = ASSET_CLASSES.find((c) => c === value);
  if (known === undefined) throw new TypeError(`unknown asset class ${String(value)}`);
  return known;
}

export function barSeriesOf(row: SqlRow): BarSeriesSummary {
  return {
    symbol: text(row, 'symbol'),
    venue: text(row, 'venue'),
    timeframe: text(row, 'timeframe'),
    assetClass: assetClass(row.asset_class),
    bars: real(row, 'bars'),
    firstMs: real(row, 'first_ms'),
    lastMs: real(row, 'last_ms'),
    firstOpen: real(row, 'first_open'),
    lastClose: real(row, 'last_close'),
    day: {
      low: real(row, 'day_low'),
      high: real(row, 'day_high'),
      volume: real(row, 'day_volume'),
      traded: real(row, 'day_traded'),
      referenceClose: row.reference_close === null || row.reference_close === undefined ? null : real(row, 'reference_close'),
    },
  };
}

/** The same summary from bars in memory (one series, sorted by `ts_open`); `null` without bars. */
export function summarizeBars(bars: readonly NormalizedBar[]): BarSeriesSummary | null {
  const first = bars[0];
  const last = bars[bars.length - 1];
  if (first === undefined || last === undefined) return null;
  const day: DaySummary = { low: last.low, high: last.high, volume: 0, traded: 0, referenceClose: null };
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const bar = bars[i] as NormalizedBar;
    if (bar.ts_open <= last.ts_open - DAY_MS) {
      day.referenceClose = bar.close;
      break;
    }
    day.low = Math.min(day.low, bar.low);
    day.high = Math.max(day.high, bar.high);
    day.volume += bar.volume;
    day.traded += bar.quote_volume > 0 ? bar.quote_volume : bar.volume * bar.close;
  }
  return {
    symbol: last.symbol,
    venue: last.venue,
    timeframe: last.timeframe,
    assetClass: last.asset_class,
    bars: bars.length,
    firstMs: first.ts_open,
    lastMs: last.ts_open,
    firstOpen: first.open,
    lastClose: last.close,
    day,
  };
}

const REQUIRED = ['open', 'high', 'low', 'close', 'volume', 'quote_volume', 'trades_count'] as const;
const OPTIONAL = ['funding_rate', 'open_interest'] as const;

/**
 * The bars passing `predicate` as one list per column, sorted by `ts_open`: one row per asset
 * class, which is one row for any real series. A column without values comes back as NULL.
 */
export function seriesColumnsSql(predicate: string): string {
  const list = (value: string) => `list(CAST(${value} AS DOUBLE) ORDER BY ts_open)`;
  const columns = [
    `${list('epoch_ms(ts_open)')} AS ts_open`,
    ...REQUIRED.map((c) => `${list(c)} AS ${c}`),
    ...OPTIONAL.map((c) => `CASE WHEN count(${c}) > 0 THEN ${list(c)} END AS ${c}`),
  ];
  return `SELECT asset_class, ${columns.join(', ')} FROM ${TABLE} WHERE ${predicate} GROUP BY asset_class ORDER BY asset_class`;
}

type Values = ArrayLike<number | null>;

/** A list value as DuckDB's clients return it: a JavaScript array, or an Arrow vector. */
function valuesOf(row: SqlRow, column: string): Values {
  const value = row[column];
  if (Array.isArray(value)) return value as Values;
  const vector = value as { nullCount?: number; toArray?: () => Values; [Symbol.iterator]?: unknown } | null | undefined;
  if (vector?.nullCount === 0 && typeof vector.toArray === 'function') return vector.toArray();
  if (typeof vector?.[Symbol.iterator] === 'function') return Array.from(vector as unknown as Iterable<number | null>);
  throw new TypeError(`expected a list in ${column}, got ${String(value)}`);
}

/** The bars of {@link seriesColumnsSql}'s rows, equal to what `DataLake.fetch` returns. */
export function barsOfColumns(id: Pick<NormalizedBar, 'symbol' | 'venue' | 'timeframe'>, rows: readonly SqlRow[]): NormalizedBar[] {
  const { symbol, venue, timeframe } = id;
  const out: NormalizedBar[] = [];
  for (const row of rows) {
    const asset_class = assetClass(row.asset_class);
    const ts = valuesOf(row, 'ts_open');
    const [open, high, low, close, volume, quoteVolume, trades] = REQUIRED.map((c) => {
      const values = valuesOf(row, c);
      if (values.length !== ts.length) throw new TypeError(`${c} has ${values.length} values for ${ts.length} bars`);
      return values as ArrayLike<number>;
    }) as [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>, ArrayLike<number>, ArrayLike<number>, ArrayLike<number>, ArrayLike<number>];
    const [funding, interest] = OPTIONAL.map((c) => (row[c] === null || row[c] === undefined ? null : valuesOf(row, c))) as [Values | null, Values | null];
    for (let i = 0; i < ts.length; i += 1) {
      const bar: NormalizedBar = {
        symbol,
        venue,
        asset_class,
        timeframe,
        ts_open: ts[i] as number,
        open: open[i] as number,
        high: high[i] as number,
        low: low[i] as number,
        close: close[i] as number,
        volume: volume[i] as number,
        quote_volume: quoteVolume[i] as number,
        trades_count: trades[i] as number,
      };
      const f = funding?.[i];
      if (f !== null && f !== undefined) bar.funding_rate = f;
      const oi = interest?.[i];
      if (oi !== null && oi !== undefined) bar.open_interest = oi;
      out.push(bar);
    }
  }
  return rows.length > 1 ? out.sort((a, b) => a.ts_open - b.ts_open) : out;
}
