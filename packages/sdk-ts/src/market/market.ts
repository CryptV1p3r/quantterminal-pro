/**
 * Market reference data next to the canonical primitives: index and crypto snapshots for the
 * heatmaps, company fundamentals, and the macro calendar. The tables are defined in
 * `schemas/duckdb/002_market_data.sql` (`MARKET_DATA_DDL` is that file's statements). The Python
 * SDK loads them from SEC EDGAR, FRED, iShares and CoinGecko (`quantterminal market`) and exports
 * Parquet; `MarketStore` imports those files, or CSV with the same columns, into any lake engine.
 */

import { firstValue, toCount, type LakeEngine, type SqlRow } from '../lake/engine.ts';
import { sqlString } from '../lake/sql.ts';

export const MARKET_DATA_DDL = `
CREATE TABLE IF NOT EXISTS market_snapshot (
    universe   VARCHAR      NOT NULL,
    symbol     VARCHAR      NOT NULL,
    name       VARCHAR      NOT NULL,
    sector     VARCHAR      NOT NULL,
    industry   VARCHAR,
    weight     DOUBLE       NOT NULL CHECK (weight >= 0),
    price      DOUBLE,
    change_pct DOUBLE,
    volume     DOUBLE,
    as_of      TIMESTAMP_MS NOT NULL,
    source     VARCHAR      NOT NULL,
    PRIMARY KEY (universe, symbol, as_of)
);

CREATE TABLE IF NOT EXISTS fundamentals (
    symbol        VARCHAR NOT NULL,
    cik           VARCHAR,
    metric        VARCHAR NOT NULL,
    fiscal_year   INTEGER NOT NULL,
    fiscal_period VARCHAR NOT NULL CHECK (fiscal_period IN ('FY', 'Q')),
    period_end    DATE    NOT NULL,
    value         DOUBLE  NOT NULL,
    unit          VARCHAR NOT NULL,
    form          VARCHAR,
    filed         DATE,
    source        VARCHAR NOT NULL,
    PRIMARY KEY (symbol, metric, fiscal_period, period_end)
);

CREATE TABLE IF NOT EXISTS macro_events (
    event_id   VARCHAR      NOT NULL PRIMARY KEY,
    ts         TIMESTAMP_MS NOT NULL,
    country    VARCHAR      NOT NULL,
    name       VARCHAR      NOT NULL,
    importance TINYINT      NOT NULL CHECK (importance BETWEEN 1 AND 3),
    actual     DOUBLE,
    forecast   DOUBLE,
    previous   DOUBLE,
    unit       VARCHAR,
    source     VARCHAR      NOT NULL
);
`;

export const MARKET_TABLES = ['market_snapshot', 'fundamentals', 'macro_events'] as const;
export type MarketTable = (typeof MARKET_TABLES)[number];

/** One constituent of a heatmap universe at one time. */
export interface SnapshotRow {
  universe: string;
  symbol: string;
  name: string;
  sector: string;
  industry: string | null;
  /** Tile size: index weight, market cap or traded value (any non-negative scale). */
  weight: number;
  price: number | null;
  /** Fractional change (0.012 = +1.2%). */
  change_pct: number | null;
  volume: number | null;
  /** Epoch milliseconds. */
  as_of: number;
  source: string;
}

/** One reported value of a company metric for a fiscal year (`FY`) or quarter (`Q`). */
export interface FundamentalRow {
  symbol: string;
  cik: string | null;
  metric: string;
  fiscal_year: number;
  fiscal_period: 'FY' | 'Q';
  /** `YYYY-MM-DD`. */
  period_end: string;
  value: number;
  unit: string;
  form: string | null;
  /** `YYYY-MM-DD`. */
  filed: string | null;
  source: string;
}

/** A scheduled or released economic indicator. */
export interface MacroEvent {
  event_id: string;
  /** Epoch milliseconds. */
  ts: number;
  country: string;
  name: string;
  importance: 1 | 2 | 3;
  actual: number | null;
  forecast: number | null;
  previous: number | null;
  unit: string | null;
  source: string;
}

export interface MarketRows {
  market_snapshot: SnapshotRow;
  fundamentals: FundamentalRow;
  macro_events: MacroEvent;
}

type ColumnType = 'VARCHAR' | 'DOUBLE' | 'INTEGER' | 'TINYINT' | 'DATE' | 'TIMESTAMP_MS';

interface Column {
  name: string;
  type: ColumnType;
  required: boolean;
}

const col = (name: string, type: ColumnType, required = true): Column => ({ name, type, required });

/** Columns of each table, in DDL order. */
export const MARKET_COLUMNS: Record<MarketTable, readonly Column[]> = {
  market_snapshot: [
    col('universe', 'VARCHAR'),
    col('symbol', 'VARCHAR'),
    col('name', 'VARCHAR'),
    col('sector', 'VARCHAR'),
    col('industry', 'VARCHAR', false),
    col('weight', 'DOUBLE'),
    col('price', 'DOUBLE', false),
    col('change_pct', 'DOUBLE', false),
    col('volume', 'DOUBLE', false),
    col('as_of', 'TIMESTAMP_MS'),
    col('source', 'VARCHAR'),
  ],
  fundamentals: [
    col('symbol', 'VARCHAR'),
    col('cik', 'VARCHAR', false),
    col('metric', 'VARCHAR'),
    col('fiscal_year', 'INTEGER'),
    col('fiscal_period', 'VARCHAR'),
    col('period_end', 'DATE'),
    col('value', 'DOUBLE'),
    col('unit', 'VARCHAR'),
    col('form', 'VARCHAR', false),
    col('filed', 'DATE', false),
    col('source', 'VARCHAR'),
  ],
  macro_events: [
    col('event_id', 'VARCHAR'),
    col('ts', 'TIMESTAMP_MS'),
    col('country', 'VARCHAR'),
    col('name', 'VARCHAR'),
    col('importance', 'TINYINT'),
    col('actual', 'DOUBLE', false),
    col('forecast', 'DOUBLE', false),
    col('previous', 'DOUBLE', false),
    col('unit', 'VARCHAR', false),
    col('source', 'VARCHAR'),
  ],
};

export const MARKET_KEYS: Record<MarketTable, readonly string[]> = {
  market_snapshot: ['universe', 'symbol', 'as_of'],
  fundamentals: ['symbol', 'metric', 'fiscal_period', 'period_end'],
  macro_events: ['event_id'],
};

export class MarketDataError extends Error {
  constructor(
    readonly origin: string,
    message: string,
  ) {
    super(`${origin}: ${message}`);
    this.name = 'MarketDataError';
  }
}

/** Which market table a file holds, from the columns it has (the one whose required columns are all present). */
export function detectMarketTable(columns: ReadonlySet<string>): MarketTable | null {
  const matches = MARKET_TABLES.filter((t) => MARKET_COLUMNS[t].every((c) => !c.required || columns.has(c.name)));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/** A time of day followed by a UTC offset (a bare date such as `2026-12-05` has none). */
const OFFSET = String.raw`\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|z|[+-]\d{2}(:?\d{2})?)$`;

/** SQL turning a source column of DuckDB type `sourceType` into epoch milliseconds. Text without an offset is UTC. */
function epochMsSql(column: string, sourceType: string): string {
  const type = sourceType.toUpperCase();
  // epoch_ms of a TIMESTAMP WITH TIME ZONE is absolute; of a naive TIMESTAMP, UTC. Other
  // precisions go through TIMESTAMP (DuckDB 2.0 cannot take epoch_ms of a TIMESTAMP_MS).
  if (type === 'TIMESTAMP WITH TIME ZONE') return `epoch_ms(${column})`;
  if (type.startsWith('TIMESTAMP') || type === 'DATE') return `epoch_ms(CAST(${column} AS TIMESTAMP))`;
  if (/^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT)$/.test(type)) {
    return `CAST(${column} AS BIGINT)`;
  }
  const text = `trim(CAST(${column} AS VARCHAR))`;
  return (
    `CASE WHEN ${text} IS NULL THEN NULL ` +
    `WHEN regexp_full_match(${text}, '\\d+') THEN CAST(${text} AS BIGINT) ` +
    `WHEN regexp_matches(${text}, ${sqlString(OFFSET)}) THEN epoch_ms(CAST(${text} AS TIMESTAMPTZ)) ` +
    `ELSE epoch_ms(CAST(${text} AS TIMESTAMP)) END`
  );
}

function projection(table: MarketTable, available: ReadonlyMap<string, string>, origin: string): string {
  const missing = MARKET_COLUMNS[table].filter((c) => c.required && !available.has(c.name)).map((c) => c.name);
  if (missing.length > 0) throw new MarketDataError(origin, `missing column(s) for ${table}: ${missing.join(', ')}`);
  return MARKET_COLUMNS[table]
    .map((c) => {
      const source = available.get(c.name);
      if (source === undefined) return `CAST(NULL AS ${c.type}) AS ${c.name}`;
      const ref = `"${c.name}"`;
      if (c.type === 'TIMESTAMP_MS') return `CAST(epoch_ms(${epochMsSql(ref, source)}) AS TIMESTAMP_MS) AS ${c.name}`;
      if (c.type === 'VARCHAR') return `CAST(NULLIF(trim(CAST(${ref} AS VARCHAR)), '') AS VARCHAR) AS ${c.name}`;
      if (source.toUpperCase() === 'VARCHAR') return `CAST(NULLIF(trim(${ref}), '') AS ${c.type}) AS ${c.name}`;
      return `CAST(${ref} AS ${c.type}) AS ${c.name}`;
    })
    .join(', ');
}

/** SQL reading a table as plain JSON values (times as epoch ms, dates as `YYYY-MM-DD`). */
function readColumns(table: MarketTable): string {
  return MARKET_COLUMNS[table]
    .map((c) => {
      if (c.type === 'TIMESTAMP_MS') return `CAST(epoch_ms(CAST(${c.name} AS TIMESTAMP)) AS DOUBLE) AS ${c.name}`;
      if (c.type === 'DATE') return `strftime(${c.name}, '%Y-%m-%d') AS ${c.name}`;
      if (c.type === 'INTEGER' || c.type === 'TINYINT') return `CAST(${c.name} AS INTEGER) AS ${c.name}`;
      return c.name;
    })
    .join(', ');
}

let scratchCounter = 0;

export interface MacroFilter {
  /** Epoch ms, inclusive. */
  from?: number;
  /** Epoch ms, inclusive. */
  to?: number;
  minImportance?: 1 | 2 | 3;
  countries?: readonly string[];
}

export interface UniverseSummary {
  universe: string;
  as_of: number;
  count: number;
}

/** The market tables of a lake. */
export class MarketStore {
  private constructor(readonly engine: LakeEngine) {}

  /** Creates the tables if needed. */
  static async open(engine: LakeEngine): Promise<MarketStore> {
    for (const statement of MARKET_DATA_DDL.split(';')) {
      if (statement.trim() !== '') await engine.query(statement);
    }
    return new MarketStore(engine);
  }

  /** Imports a Parquet or CSV file into `table` (detected from its columns when omitted), replacing rows with the same key. Returns the rows written. */
  async importFile(fileName: string, bytes: Uint8Array, table?: MarketTable): Promise<{ table: MarketTable; rows: number }> {
    const parquet = /\.parquet$/i.test(fileName);
    if (!parquet && !/\.csv$/i.test(fileName)) throw new MarketDataError(fileName, 'expected a .parquet or .csv file');
    const path = this.engine.scratchPath(`market-${scratchCounter++}${parquet ? '.parquet' : '.csv'}`);
    await this.engine.writeFile(path, bytes);
    try {
      const scan = parquet
        ? `read_parquet(${sqlString(path)})`
        : `read_csv(${sqlString(path)}, header = true, all_varchar = true, delim = ',', quote = '"', escape = '"')`;
      return await this.insertFrom(scan, fileName, table);
    } finally {
      await this.engine.removeFile(path);
    }
  }

  /** Writes rows built in code (for example a fresh CoinGecko snapshot). */
  async upsert<T extends MarketTable>(table: T, rows: readonly MarketRows[T][]): Promise<number> {
    if (rows.length === 0) return 0;
    const path = this.engine.scratchPath(`market-${scratchCounter++}.json`);
    await this.engine.writeFile(path, new TextEncoder().encode(JSON.stringify(rows)));
    try {
      const columns = MARKET_COLUMNS[table]
        .map((c) => `${c.name}: '${c.type === 'TIMESTAMP_MS' ? 'BIGINT' : c.type === 'DATE' ? 'VARCHAR' : c.type}'`)
        .join(', ');
      const scan = `read_json(${sqlString(path)}, format = 'array', columns = {${columns}})`;
      return (await this.insertFrom(scan, table, table)).rows;
    } finally {
      await this.engine.removeFile(path);
    }
  }

  private async insertFrom(scan: string, origin: string, wanted?: MarketTable): Promise<{ table: MarketTable; rows: number }> {
    const described = await this.engine.query(`DESCRIBE SELECT * FROM ${scan}`);
    const available = new Map(described.map((d) => [String(d.column_name), String(d.column_type)]));
    const table = wanted ?? detectMarketTable(new Set(available.keys()));
    if (table === null) {
      throw new MarketDataError(origin, `columns match no market table (${[...available.keys()].join(', ')})`);
    }
    const select = `SELECT ${projection(table, available, origin)} FROM ${scan}`;
    const keys = MARKET_KEYS[table].join(', ');
    try {
      const duplicate = await this.engine.query(`SELECT ${keys} FROM (${select}) GROUP BY ${keys} HAVING count(*) > 1 LIMIT 1`);
      if (duplicate[0] !== undefined) {
        throw new MarketDataError(origin, `duplicate key ${JSON.stringify(duplicate[0], (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v))}`);
      }
      const names = MARKET_COLUMNS[table].map((c) => c.name).join(', ');
      const result = await this.engine.query(`INSERT OR REPLACE INTO ${table} (${names}) ${select}`);
      return { table, rows: toCount(firstValue(result)) };
    } catch (error) {
      if (error instanceof MarketDataError) throw error;
      throw new MarketDataError(origin, error instanceof Error ? error.message : String(error));
    }
  }

  private async read<T extends MarketTable>(table: T, where = '', params: readonly (string | number)[] = [], order = ''): Promise<MarketRows[T][]> {
    const rows: SqlRow[] = await this.engine.query(`SELECT ${readColumns(table)} FROM ${table} ${where} ${order}`, params);
    return rows as unknown as MarketRows[T][];
  }

  /** Each universe's latest snapshot time and size. */
  async universes(): Promise<UniverseSummary[]> {
    const rows = await this.engine.query(
      `SELECT universe, CAST(epoch_ms(CAST(max(as_of) AS TIMESTAMP)) AS DOUBLE) AS as_of FROM market_snapshot GROUP BY universe ORDER BY universe`,
    );
    const out: UniverseSummary[] = [];
    for (const row of rows) {
      const universe = String(row.universe);
      const count = await this.engine.query(
        `SELECT count(*) AS n FROM market_snapshot WHERE universe = ? AND as_of = (SELECT max(as_of) FROM market_snapshot WHERE universe = ?)`,
        [universe, universe],
      );
      out.push({ universe, as_of: Number(row.as_of), count: toCount(firstValue(count)) });
    }
    return out;
  }

  /** A universe's latest snapshot, largest first. */
  async snapshot(universe: string): Promise<SnapshotRow[]> {
    return this.read(
      'market_snapshot',
      'WHERE universe = ? AND as_of = (SELECT max(as_of) FROM market_snapshot WHERE universe = ?)',
      [universe, universe],
      'ORDER BY weight DESC, symbol',
    );
  }

  /** Symbols with fundamentals. */
  async fundamentalSymbols(): Promise<string[]> {
    const rows = await this.engine.query('SELECT DISTINCT symbol FROM fundamentals ORDER BY symbol');
    return rows.map((r) => String(r.symbol));
  }

  /** A company's reported values, oldest period first. */
  async fundamentals(symbol: string): Promise<FundamentalRow[]> {
    return this.read('fundamentals', 'WHERE symbol = ?', [symbol], 'ORDER BY period_end, fiscal_period, metric');
  }

  /** Calendar events in time order. */
  async macroEvents(filter: MacroFilter = {}): Promise<MacroEvent[]> {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.from !== undefined) {
      conditions.push('ts >= epoch_ms(CAST(? AS BIGINT))');
      params.push(filter.from);
    }
    if (filter.to !== undefined) {
      conditions.push('ts <= epoch_ms(CAST(? AS BIGINT))');
      params.push(filter.to);
    }
    if (filter.minImportance !== undefined) {
      conditions.push('importance >= ?');
      params.push(filter.minImportance);
    }
    if (filter.countries !== undefined && filter.countries.length > 0) {
      conditions.push(`country IN (${filter.countries.map(() => '?').join(', ')})`);
      params.push(...filter.countries);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.read('macro_events', where, params, 'ORDER BY ts, event_id');
  }

  /** Takes events out of the calendar: a release that was moved or cancelled. */
  async removeMacroEvents(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.engine.query(`DELETE FROM macro_events WHERE event_id IN (${ids.map(() => '?').join(', ')})`, [...ids]);
  }

  /** Countries in the calendar. */
  async macroCountries(): Promise<string[]> {
    const rows = await this.engine.query('SELECT DISTINCT country FROM macro_events ORDER BY country');
    return rows.map((r) => String(r.country));
  }
}

// -- parsers of public sources usable from the browser ---------------------------------------------

function number(text: string | undefined): number | null {
  if (text === undefined) return null;
  const cleaned = text.replaceAll(',', '').trim();
  if (cleaned === '' || cleaned === '-') return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/** Splits one CSV line (RFC 4180 quotes). */
export function csvFields(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      fields.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  fields.push(field);
  return fields;
}

/** One holding of an iShares fund. */
export interface FundHolding {
  /** The ticker as iShares writes it (`BRK B`). */
  symbol: string;
  name: string;
  sector: string;
  /** Share of the fund as the file rounds it (0.0694 = 6.94 %). */
  weight: number;
  /** US dollars the fund holds of it: the weight without the rounding, which is zero for the smallest. */
  value: number | null;
  /** Closing price on the day of the file. */
  price: number | null;
}

export interface FundHoldings {
  /** The fund's name, from the first line. */
  fund: string;
  /** Epoch milliseconds of the holdings date, UTC midnight. */
  asOf: number | null;
  /** Shares only (no cash, futures or money market lines), in the file's order. */
  holdings: FundHolding[];
}

/** The weight column has had two names; the S&P 500 fund's file calls it `Market Weight` since late 2026. */
const WEIGHT_COLUMNS = ['Weight (%)', 'Market Weight'];

/**
 * The equity holdings of an iShares fund CSV: the fund details before the `Ticker,` header and the
 * disclaimers after the table are skipped, as are holdings without a ticker or a weight (rights and
 * other leftovers of corporate actions).
 */
export function parseISharesFund(text: string): FundHoldings {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('Ticker,'));
  if (start < 0) throw new MarketDataError('holdings', "not an iShares holdings file: no 'Ticker,' header");
  const header = csvFields(lines[start] ?? '');
  const column = (name: string) => header.indexOf(name);
  const weightAt = WEIGHT_COLUMNS.map(column).find((i) => i >= 0) ?? -1;
  const [tickerAt, nameAt, sectorAt, classAt, valueAt, priceAt] = ['Ticker', 'Name', 'Sector', 'Asset Class', 'Market Value', 'Price'].map(column) as [number, number, number, number, number, number];
  const holdings: FundHolding[] = [];
  for (const line of lines.slice(start + 1)) {
    const f = csvFields(line);
    const symbol = f[tickerAt]?.trim() ?? '';
    const percent = number(f[weightAt]);
    if (f[classAt] !== 'Equity' || symbol === '' || symbol === '-' || percent === null) continue;
    holdings.push({
      symbol,
      name: (f[nameAt] ?? symbol).trim(),
      sector: (f[sectorAt] ?? '').trim() || 'Other',
      weight: percent / 100,
      value: number(f[valueAt]),
      price: number(f[priceAt]),
    });
  }
  return { fund: csvFields(lines[0] ?? '')[0]?.trim() ?? '', asOf: isharesHoldingsDate(text), holdings };
}

/**
 * Equity holdings of an iShares fund CSV (for IVV, the S&P 500 with sectors and weights) as
 * snapshot rows, as the Python SDK's `parse_ishares_holdings` reads them.
 */
export function parseISharesHoldings(text: string, asOf?: number, universe = 'sp500'): SnapshotRow[] {
  const { asOf: dated, holdings } = parseISharesFund(text);
  const snapshotTime = asOf ?? dated;
  if (snapshotTime === null) throw new MarketDataError('holdings', "no 'Fund Holdings as of' date; pass the snapshot time");
  return holdings.map((h) => ({
    universe,
    symbol: h.symbol,
    name: h.name,
    sector: h.sector,
    industry: null,
    weight: h.weight,
    price: h.price,
    change_pct: null,
    volume: null,
    as_of: snapshotTime,
    source: 'ishares',
  }));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The `Fund Holdings as of,"Dec 08, 2026"` date of an iShares holdings file, as UTC midnight. */
export function isharesHoldingsDate(text: string): number | null {
  const match = /^Fund Holdings as of,"?([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4})/m.exec(text);
  if (match === null) return null;
  const month = MONTHS.indexOf((match[1] ?? '').toLowerCase());
  return month < 0 ? null : Date.UTC(Number(match[3]), month, Number(match[2]));
}

export interface CoinGeckoMarket {
  symbol: string;
  name: string;
  current_price?: number | null;
  market_cap?: number | null;
  total_volume?: number | null;
  price_change_percentage_24h?: number | null;
  last_updated?: string | null;
}

/** `/coins/markets` rows as the crypto universe, sized by market cap (mirrors the Python SDK). */
export function parseCoinGeckoMarkets(payload: unknown): SnapshotRow[] {
  if (!Array.isArray(payload)) throw new MarketDataError('coingecko', 'expected an array of markets');
  const rows = new Map<string, SnapshotRow>();
  let newest = Number.NEGATIVE_INFINITY;
  for (const raw of payload as unknown[]) {
    if (typeof raw !== 'object' || raw === null) continue;
    const coin = raw as Partial<CoinGeckoMarket>;
    const cap = coin.market_cap;
    const updated = coin.last_updated;
    if (typeof cap !== 'number' || cap <= 0 || typeof updated !== 'string' || typeof coin.symbol !== 'string') continue;
    const asOf = Date.parse(updated);
    if (!Number.isFinite(asOf)) continue;
    newest = Math.max(newest, asOf);
    const symbol = coin.symbol.toUpperCase();
    // Two coins can share a ticker, and a snapshot holds one row for each: the larger coin.
    if ((rows.get(symbol)?.weight ?? 0) >= cap) continue;
    const change = coin.price_change_percentage_24h;
    rows.set(symbol, {
      universe: 'crypto',
      symbol,
      name: typeof coin.name === 'string' ? coin.name : symbol,
      sector: 'Crypto',
      industry: null,
      weight: cap,
      price: typeof coin.current_price === 'number' ? coin.current_price : null,
      change_pct: typeof change === 'number' ? change / 100 : null,
      volume: typeof coin.total_volume === 'number' ? coin.total_volume : null,
      as_of: asOf,
      source: 'coingecko',
    });
  }
  // The coins were priced seconds apart, but they are one snapshot, and a snapshot has one time.
  return [...rows.values()].map((row) => ({ ...row, as_of: newest }));
}

/** CoinGecko's public `/coins/markets` endpoint for the top `count` coins by market cap. */
export function coinGeckoMarketsUrl(count = 100): string {
  const query = new URLSearchParams({ vs_currency: 'usd', order: 'market_cap_desc', per_page: String(count), page: '1' });
  return `https://api.coingecko.com/api/v3/coins/markets?${query.toString()}`;
}
