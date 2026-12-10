/**
 * Arrow IPC for the five primitives with apache-arrow: canonical schemas (same as the Rust and
 * Python SDKs), encoding validated rows, and decoding IPC from any writer into wire objects.
 */

import {
  type Data,
  Field,
  Float64,
  Int64,
  List,
  Schema,
  Struct,
  Table,
  TimeUnit,
  TimestampMillisecond,
  TimestampNanosecond,
  Type,
  type DataType,
  Utf8,
  Vector,
  makeData,
  makeVector,
  tableFromIPC,
  tableToIPC,
  vectorFromArray,
} from 'apache-arrow';

import type { PrimitiveName, PrimitiveTypes } from '../primitives.ts';
import { TABLE_CONTRACTS, type Column, type DuckType } from '../schema/columns.ts';

export const PRIMITIVE_METADATA_KEY = 'quantterminal.primitive';
export const SCHEMA_VERSION_METADATA_KEY = 'quantterminal.schema_version';
export const SCHEMA_VERSION = '1';

function arrowType(type: DuckType): DataType {
  switch (type.kind) {
    case 'VARCHAR':
      return new Utf8();
    case 'DOUBLE':
      return new Float64();
    case 'BIGINT':
      return new Int64();
    case 'TIMESTAMP':
      return new TimestampMillisecond();
    case 'TIMESTAMP_NS':
      return new TimestampNanosecond();
    case 'STRUCT':
      // Nested members are nullable, as DuckDB declares them; presence is enforced by decoders.
      return new Struct(type.fields.map((f) => new Field(f.name, arrowType(f.type), true)));
    case 'LIST':
      return new List(new Field('item', arrowType(type.item), true));
  }
}

/** Canonical Arrow schema of a primitive, stamped with primitive and schema-version metadata. */
export function arrowSchema(kind: PrimitiveName): Schema {
  const fields = TABLE_CONTRACTS[kind].columns.map((c) => new Field(c.name, arrowType(c.type), c.nullable));
  return new Schema(
    fields,
    new Map([
      [PRIMITIVE_METADATA_KEY, kind],
      [SCHEMA_VERSION_METADATA_KEY, SCHEMA_VERSION],
    ]),
  );
}

/** Fills absent nested members with null (the struct builder cannot take `undefined`). */
function complete(type: DuckType, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (type.kind === 'STRUCT') {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(type.fields.map((f) => [f.name, complete(f.type, source[f.name])]));
  }
  if (type.kind === 'LIST') return (value as unknown[]).map((item) => complete(type.item, item));
  return value;
}

function columnVector(column: Column, values: unknown[]): Vector {
  const type = arrowType(column.type);
  switch (column.type.kind) {
    case 'BIGINT':
      return vectorFromArray(
        values.map((v) => (v === undefined || v === null ? null : BigInt(v as number))),
        type as Int64,
      );
    case 'TIMESTAMP_NS': {
      // vectorFromArray cannot take bigint timestamps; build the int64 buffer directly.
      if (values.some((v) => v === undefined || v === null)) throw new TypeError(`${column.name} has missing values`);
      const data = BigInt64Array.from(values as bigint[]);
      return makeVector(makeData({ type: type as TimestampNanosecond, length: data.length, nullCount: 0, data }));
    }
    default:
      return vectorFromArray(
        values.map((v) => complete(column.type, v)),
        type,
      );
  }
}

/** Encodes validated rows of one primitive as an Arrow table with the canonical schema. */
export function toArrowTable<K extends PrimitiveName>(kind: K, rows: readonly PrimitiveTypes[K][]): Table {
  const schema = arrowSchema(kind);
  const columns: Record<string, Vector> = {};
  for (const column of TABLE_CONTRACTS[kind].columns) {
    columns[column.name] = columnVector(
      column,
      rows.map((row) => (row as unknown as Record<string, unknown>)[column.name]),
    );
  }
  return new Table(schema, columns);
}

/** Arrow IPC file format (Feather v2) bytes of validated rows. */
export function toArrowIpc<K extends PrimitiveName>(kind: K, rows: readonly PrimitiveTypes[K][]): Uint8Array {
  return tableToIPC(toArrowTable(kind, rows), 'file');
}

/** Refuses a file stamped as another primitive or another schema version. */
export function checkMetadata(kind: PrimitiveName, origin: string, metadata: ReadonlyMap<string, string>): void {
  const stored = metadata.get(PRIMITIVE_METADATA_KEY);
  if (stored !== undefined && stored !== kind) throw new RangeError(`${origin} holds ${stored} rows, not ${kind}`);
  const version = metadata.get(SCHEMA_VERSION_METADATA_KEY);
  if (version !== undefined && version !== SCHEMA_VERSION) {
    throw new RangeError(`${origin} uses canonical schema version ${version}; this SDK reads ${SCHEMA_VERSION}`);
  }
}

const NANOS_PER_UNIT: Record<TimeUnit, bigint> = {
  [TimeUnit.SECOND]: 1_000_000_000n,
  [TimeUnit.MILLISECOND]: 1_000_000n,
  [TimeUnit.MICROSECOND]: 1_000n,
  [TimeUnit.NANOSECOND]: 1n,
};

/** Raw int64 timestamps of a column in nanoseconds (any unit, zone-aware or not: values are UTC). */
function timestampNanos(vector: Vector, origin: string): Array<bigint | null> {
  const out: Array<bigint | null> = [];
  for (const chunk of vector.data as Array<Data>) {
    const unit = (chunk.type as unknown as { unit: TimeUnit }).unit;
    const scale = NANOS_PER_UNIT[unit];
    const values = chunk.values as unknown as BigInt64Array;
    for (let i = 0; i < chunk.length; i++) {
      out.push(chunk.getValid(i) ? (values[chunk.offset + i] as bigint) * scale : null);
    }
  }
  if (out.length !== vector.length) throw new Error(`${origin}: unexpected timestamp layout`);
  return out;
}

function plain(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  if (value instanceof Vector) return [...value].map(plain);
  if (typeof value === 'object' && 'toJSON' in value && typeof value.toJSON === 'function') {
    const json = (value as { toJSON(): Record<string, unknown> }).toJSON();
    return Object.fromEntries(Object.entries(json).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

/**
 * Wire objects (as `decode` accepts) from an Arrow IPC file or stream written by any engine.
 * Columns are matched by name, extra columns ignored, absent nullable columns omitted.
 */
export function wireRowsFromArrow(kind: PrimitiveName, bytes: Uint8Array, origin: string): Array<Record<string, unknown>> {
  const table = tableFromIPC(bytes);
  checkMetadata(kind, origin, table.schema.metadata);
  const columns = TABLE_CONTRACTS[kind].columns;
  const missing = columns.filter((c) => !c.nullable && table.getChild(c.name) === null).map((c) => c.name);
  if (missing.length > 0) throw new RangeError(`${origin}: missing ${kind} columns [${missing.map((m) => `'${m}'`).join(', ')}]`);
  const rows: Array<Record<string, unknown>> = Array.from({ length: table.numRows }, () => ({}));
  for (const column of columns) {
    const vector = table.getChild(column.name);
    if (vector === null) continue;
    let values: unknown[];
    if (column.type.kind === 'TIMESTAMP' || column.type.kind === 'TIMESTAMP_NS') {
      if (vector.type.typeId !== Type.Timestamp) throw new TypeError(`${origin}: ${column.name} is ${String(vector.type)}, not a timestamp`);
      const nanos = timestampNanos(vector, origin);
      values = nanos.map((ns, row) => {
        if (ns === null || column.type.kind === 'TIMESTAMP_NS') return ns === null ? null : ns.toString();
        if (ns % 1_000_000n !== 0n) throw new RangeError(`${origin}: row ${row}, column ${column.name}: sub-millisecond timestamp`);
        return Number(ns / 1_000_000n);
      });
    } else {
      values = [...vector].map(plain);
    }
    values.forEach((value, row) => {
      if (value !== null) (rows[row] as Record<string, unknown>)[column.name] = value;
    });
  }
  return rows;
}
