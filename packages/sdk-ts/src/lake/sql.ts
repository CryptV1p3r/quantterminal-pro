/**
 * SQL the lake runs against DuckDB, rendered from the column contract. The CSV and projection
 * rules match the Python SDK (`quantterminal.interchange`) statement for statement, so both write
 * and read the same files (`schemas/INTERCHANGE.md`).
 */

import { PRIMITIVE_TABLES, type PrimitiveName } from '../primitives.ts';
import { TABLE_CONTRACTS, duckTypeSql, type Column, type DuckType } from '../schema/columns.ts';

export type SqlValue = string | number | bigint | boolean | null;
export type OnConflict = 'replace' | 'ignore' | 'error';

export const INSERT_VERB: Record<OnConflict, string> = {
  replace: 'INSERT OR REPLACE INTO',
  ignore: 'INSERT OR IGNORE INTO',
  error: 'INSERT INTO',
};

/** Time column read by `startMs`/`endMs` filters. Positions have none. */
export const TIME_COLUMNS: Partial<Record<PrimitiveName, string>> = {
  NormalizedBar: 'ts_open',
  NormalizedTick: 'ts_ns',
  BracketOrder: 'created_at',
  VerifiedSignal: 'entry_ts',
};

/** Row filter shared by reads, counts and exports. Conditions combine with AND. */
export interface Filters {
  /** Keep rows whose symbol is listed (an empty list keeps none). */
  symbols?: readonly string[];
  /** Keep rows whose venue is listed (an empty list keeps none). */
  venues?: readonly string[];
  /** Inclusive lower bound on the time column, epoch milliseconds. */
  startMs?: number;
  /** Exclusive upper bound on the time column, epoch milliseconds. */
  endMs?: number;
  /** SQL predicate with `?` placeholders bound from `params`. */
  where?: string;
  params?: readonly SqlValue[];
}

export function columnNames(kind: PrimitiveName): string[] {
  return TABLE_CONTRACTS[kind].columns.map((c) => c.name);
}

/** The predicate (empty when unfiltered) and its parameters, in placeholder order. */
export function renderFilters(kind: PrimitiveName, filters: Filters = {}): { predicate: string; params: SqlValue[] } {
  const names = columnNames(kind);
  const clauses: string[] = [];
  const params: SqlValue[] = [];
  const membership: Array<[string, readonly string[] | undefined]> = [
    ['symbol', filters.symbols],
    ['venue', filters.venues],
  ];
  for (const [column, values] of membership) {
    if (values === undefined) continue;
    if (typeof values === 'string') throw new TypeError(`${column}s must be an array of strings, not a single string`);
    if (!names.includes(column)) throw new RangeError(`${kind} has no ${column} column to filter on`);
    if (values.length === 0) {
      clauses.push('FALSE');
      continue;
    }
    clauses.push(`${column} IN (${values.map(() => '?').join(', ')})`);
    params.push(...values);
  }
  if (filters.startMs !== undefined || filters.endMs !== undefined) {
    const timeColumn = TIME_COLUMNS[kind];
    if (timeColumn === undefined) throw new RangeError(`${kind} has no time column for startMs/endMs`);
    for (const [bound, op] of [
      [filters.startMs, '>='],
      [filters.endMs, '<'],
    ] as const) {
      if (bound === undefined) continue;
      if (!Number.isSafeInteger(bound)) throw new TypeError('startMs and endMs are integer epoch milliseconds');
      clauses.push(`${timeColumn} ${op} epoch_ms(CAST(? AS BIGINT))`);
      params.push(bound);
    }
    if (filters.startMs !== undefined && filters.endMs !== undefined && filters.startMs > filters.endMs) {
      throw new RangeError(`startMs ${filters.startMs} is after endMs ${filters.endMs}`);
    }
  }
  if (filters.where) {
    clauses.push(`(${filters.where})`);
    params.push(...(filters.params ?? []));
  } else if (filters.params && filters.params.length > 0) {
    throw new RangeError('params were given without a where clause');
  }
  return { predicate: clauses.join(' AND '), params };
}

/** `SELECT <columns> FROM <table> [WHERE ...] ORDER BY <primary key>`. */
export function selectSql(kind: PrimitiveName, predicate: string, columns = '*'): string {
  const contract = TABLE_CONTRACTS[kind];
  const where = predicate ? ` WHERE ${predicate}` : '';
  return `SELECT ${columns} FROM ${contract.table}${where} ORDER BY ${contract.primaryKey.join(', ')}`;
}

// -- JSON wire projection --------------------------------------------------------------------

function wireValue(column: Column): string {
  switch (column.type.kind) {
    case 'TIMESTAMP':
      return `epoch_ms(${column.name})`;
    case 'TIMESTAMP_NS':
      return `CAST(epoch_ns(${column.name}) AS VARCHAR)`;
    default:
      return column.name;
  }
}

/** Expression rendering a canonical row as its JSON wire form (one VARCHAR). */
export function wireJsonSql(kind: PrimitiveName, source = ''): string {
  const prefix = source ? `${source}.` : '';
  const members = TABLE_CONTRACTS[kind].columns.map((c) => `'${c.name}': ${wireValue({ ...c, name: `${prefix}${c.name}` })}`);
  return `CAST(to_json({${members.join(', ')}}) AS VARCHAR)`;
}

function wireType(type: DuckType): string {
  switch (type.kind) {
    case 'TIMESTAMP':
      return 'BIGINT';
    case 'TIMESTAMP_NS':
      return 'VARCHAR';
    default:
      return duckTypeSql(type);
  }
}

function fromWire(column: Column): string {
  const ref = `r.${column.name}`;
  switch (column.type.kind) {
    case 'TIMESTAMP':
      return `epoch_ms(${ref})`;
    case 'TIMESTAMP_NS':
      return `make_timestamp_ns(CAST(${ref} AS BIGINT))`;
    default:
      return ref;
  }
}

/**
 * Select over one JSON parameter holding an array of complete wire records (every column and
 * nested member present, `null` when absent), producing canonical columns and types.
 */
export function wireRowsSql(kind: PrimitiveName): string {
  const columns = TABLE_CONTRACTS[kind].columns;
  const record = `STRUCT(${columns.map((c) => `${c.name} ${wireType(c.type)}`).join(', ')})[]`;
  const projection = columns.map((c) => `${fromWire(c)} AS ${c.name}`).join(', ');
  return `SELECT ${projection} FROM (SELECT unnest(CAST(CAST(? AS JSON) AS ${record})) AS r)`;
}

/** `INSERT ... <select>` into the canonical table, optionally returning stored rows as wire JSON. */
export function insertSql(kind: PrimitiveName, select: string, onConflict: OnConflict, returning: boolean): string {
  const columns = columnNames(kind).join(', ');
  const tail = returning ? ` RETURNING ${wireJsonSql(kind)} AS row` : '';
  return `${INSERT_VERB[onConflict]} ${PRIMITIVE_TABLES[kind]} (${columns}) SELECT ${columns} FROM (${select})${tail}`;
}

// -- file projections ------------------------------------------------------------------------

/** Casts each canonical column to its DuckDB type; absent nullable columns become NULL. */
export function canonicalProjection(kind: PrimitiveName, available: ReadonlySet<string>, origin: string): string {
  const parts: string[] = [];
  const missing: string[] = [];
  for (const column of TABLE_CONTRACTS[kind].columns) {
    const type = duckTypeSql(column.type);
    if (available.has(column.name)) parts.push(`CAST(${column.name} AS ${type}) AS ${column.name}`);
    else if (column.nullable) parts.push(`CAST(NULL AS ${type}) AS ${column.name}`);
    else missing.push(column.name);
  }
  if (missing.length > 0) throw new MissingColumnsError(origin, kind, missing);
  return parts.join(', ');
}

/** A file lacks required canonical columns. */
export class MissingColumnsError extends Error {
  constructor(
    readonly origin: string,
    readonly kind: PrimitiveName,
    readonly missing: readonly string[],
  ) {
    super(`${origin}: missing ${kind} columns [${missing.map((m) => `'${m}'`).join(', ')}]`);
    this.name = 'MissingColumnsError';
  }
}

/** Select-list rendering a canonical table in the CSV text conventions. */
export function csvColumns(kind: PrimitiveName): string[] {
  return TABLE_CONTRACTS[kind].columns.map((c) => {
    switch (c.type.kind) {
      case 'TIMESTAMP':
        return `strftime(${c.name}, '%Y-%m-%dT%H:%M:%S.%gZ') AS ${c.name}`;
      case 'TIMESTAMP_NS':
        return `strftime(${c.name}, '%Y-%m-%dT%H:%M:%S.%nZ') AS ${c.name}`;
      case 'STRUCT':
      case 'LIST':
        return `CAST(to_json(${c.name}) AS VARCHAR) AS ${c.name}`;
      default:
        return c.name;
    }
  });
}

/** A SQL condition true on rows where `column` fails to decode. */
export interface CsvCheck {
  column: string;
  condition: string;
  expected: string;
}

const CSV_TIME_FORMATS = ['T', ' '].flatMap((sep) =>
  ['.%n', ''].flatMap((fraction) => ['Z', ''].map((zone) => `%Y-%m-%d${sep}%H:%M:%S${fraction}${zone}`)),
);
const isInteger = (raw: string) => `regexp_full_match(trim(${raw}), '[+-]?[0-9]+')`;

function timestampNs(raw: string, nanos: boolean): string {
  const fromEpoch = nanos
    ? `TRY(make_timestamp_ns(TRY_CAST(trim(${raw}) AS BIGINT)))`
    : `TRY(make_timestamp_ns(CAST(TRY_CAST(trim(${raw}) AS HUGEINT) * 1000000 AS BIGINT)))`;
  const formats = CSV_TIME_FORMATS.map((f) => `'${f}'`).join(', ');
  return `(CASE WHEN ${isInteger(raw)} THEN ${fromEpoch} ELSE TRY_STRPTIME(trim(${raw}), [${formats}]) END)`;
}

/** Projection decoding all-VARCHAR CSV columns, and the checks that locate bad fields. */
export function csvDecoders(
  kind: PrimitiveName,
  available: ReadonlySet<string>,
  origin: string,
): { projection: string; checks: CsvCheck[] } {
  const parts: string[] = [];
  const checks: CsvCheck[] = [];
  const missing: string[] = [];
  for (const column of TABLE_CONTRACTS[kind].columns) {
    const name = column.name;
    const type = duckTypeSql(column.type);
    if (!available.has(name)) {
      if (column.nullable) parts.push(`CAST(NULL AS ${type}) AS ${name}`);
      else missing.push(name);
      continue;
    }
    if (!column.nullable) checks.push({ column: name, condition: `${name} IS NULL`, expected: 'a value' });
    switch (column.type.kind) {
      case 'VARCHAR':
        parts.push(name);
        break;
      case 'DOUBLE': {
        const parsed = `TRY_CAST(${name} AS DOUBLE)`;
        checks.push({ column: name, condition: `${name} IS NOT NULL AND ${parsed} IS NULL`, expected: 'a number' });
        parts.push(`${parsed} AS ${name}`);
        break;
      }
      case 'BIGINT': {
        const parsed = `(CASE WHEN ${isInteger(name)} THEN TRY_CAST(trim(${name}) AS BIGINT) END)`;
        checks.push({ column: name, condition: `${name} IS NOT NULL AND ${parsed} IS NULL`, expected: 'an integer' });
        parts.push(`${parsed} AS ${name}`);
        break;
      }
      case 'TIMESTAMP':
      case 'TIMESTAMP_NS': {
        const nanos = column.type.kind === 'TIMESTAMP_NS';
        const parsed = timestampNs(name, nanos);
        checks.push({
          column: name,
          condition: `${name} IS NOT NULL AND ${parsed} IS NULL`,
          expected: `an ISO-8601 UTC timestamp or ${nanos ? 'epoch nanoseconds' : 'epoch milliseconds'}`,
        });
        if (nanos) {
          parts.push(`${parsed} AS ${name}`);
        } else {
          checks.push({
            column: name,
            condition: `${parsed} IS NOT NULL AND epoch_ns(${parsed}) % 1000000 <> 0`,
            expected: 'millisecond precision',
          });
          parts.push(`CAST(${parsed} AS TIMESTAMP) AS ${name}`);
        }
        break;
      }
      case 'STRUCT':
      case 'LIST': {
        const attempt = `TRY_CAST(TRY_CAST(${name} AS JSON) AS ${type})`;
        const nullLiteral = column.nullable ? ` AND trim(${name}) <> 'null'` : '';
        checks.push({
          column: name,
          condition: `${name} IS NOT NULL${nullLiteral} AND ${attempt} IS NULL`,
          expected: `JSON matching ${type}`,
        });
        parts.push(`CAST(CAST(${name} AS JSON) AS ${type}) AS ${name}`);
        break;
      }
    }
  }
  if (missing.length > 0) throw new MissingColumnsError(origin, kind, missing);
  return { projection: parts.join(', '), checks };
}

/** Quotes a string as a SQL literal. */
export function sqlString(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}
