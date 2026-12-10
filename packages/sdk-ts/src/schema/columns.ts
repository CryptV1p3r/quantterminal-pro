/**
 * Column contract of the canonical DuckDB tables and the DDL rendered from it.
 *
 * Used to create the tables in DuckDB-WASM (browser, OPFS) and DuckDB in Node. The rendered
 * DDL is tested against `schemas/duckdb/001_canonical_primitives.sql`, as are the Rust and
 * Python renderings.
 */

import { PRIMITIVE_NAMES, PRIMITIVE_TABLES, type PrimitiveName } from '../primitives.ts';

export type DuckType =
  | { kind: 'VARCHAR' }
  | { kind: 'DOUBLE' }
  | { kind: 'BIGINT' }
  | { kind: 'TIMESTAMP' }
  | { kind: 'TIMESTAMP_NS' }
  | { kind: 'STRUCT'; fields: readonly StructMember[] }
  | { kind: 'LIST'; item: DuckType };

export interface StructMember {
  name: string;
  type: DuckType;
}

export interface Column {
  name: string;
  type: DuckType;
  nullable: boolean;
}

export interface TableContract {
  table: string;
  columns: readonly Column[];
  checks: readonly string[];
  primaryKey: readonly string[];
}

const VARCHAR: DuckType = { kind: 'VARCHAR' };
const DOUBLE: DuckType = { kind: 'DOUBLE' };
const BIGINT: DuckType = { kind: 'BIGINT' };
const TIMESTAMP: DuckType = { kind: 'TIMESTAMP' };
const TIMESTAMP_NS: DuckType = { kind: 'TIMESTAMP_NS' };

const struct = (...fields: Array<[string, DuckType]>): DuckType => ({
  kind: 'STRUCT',
  fields: fields.map(([name, type]) => ({ name, type })),
});
const list = (item: DuckType): DuckType => ({ kind: 'LIST', item });
const req = (name: string, type: DuckType): Column => ({ name, type, nullable: false });
const opt = (name: string, type: DuckType): Column => ({ name, type, nullable: true });

const ASSET_CLASS_CHECK = "asset_class IN ('CRYPTO', 'EQUITY', 'FX', 'FUTURES', 'OPTIONS')";

export const TABLE_CONTRACTS: Record<PrimitiveName, TableContract> = {
  NormalizedBar: {
    table: PRIMITIVE_TABLES.NormalizedBar,
    columns: [
      req('symbol', VARCHAR),
      req('venue', VARCHAR),
      req('asset_class', VARCHAR),
      req('timeframe', VARCHAR),
      req('ts_open', TIMESTAMP),
      req('open', DOUBLE),
      req('high', DOUBLE),
      req('low', DOUBLE),
      req('close', DOUBLE),
      req('volume', DOUBLE),
      req('quote_volume', DOUBLE),
      req('trades_count', BIGINT),
      opt('funding_rate', DOUBLE),
      opt('open_interest', DOUBLE),
    ],
    checks: [
      ASSET_CLASS_CHECK,
      'high >= greatest(open, close) AND low <= least(open, close)',
      'volume >= 0 AND quote_volume >= 0 AND trades_count >= 0',
      'open_interest IS NULL OR open_interest >= 0',
    ],
    primaryKey: ['symbol', 'venue', 'timeframe', 'ts_open'],
  },
  NormalizedTick: {
    table: PRIMITIVE_TABLES.NormalizedTick,
    columns: [
      req('symbol', VARCHAR),
      req('venue', VARCHAR),
      req('ts_ns', TIMESTAMP_NS),
      req('price', DOUBLE),
      req('size', DOUBLE),
      req('aggressor_side', VARCHAR),
      req('trade_id', VARCHAR),
      opt('level2_delta', struct(['bid_depth_change', DOUBLE], ['ask_depth_change', DOUBLE])),
    ],
    checks: ["aggressor_side IN ('BUY', 'SELL')", 'size > 0'],
    primaryKey: ['symbol', 'venue', 'trade_id'],
  },
  BracketOrder: {
    table: PRIMITIVE_TABLES.BracketOrder,
    columns: [
      req('order_id', VARCHAR),
      opt('parent_id', VARCHAR),
      req('oco_group_id', VARCHAR),
      req('account_id', VARCHAR),
      req('venue', VARCHAR),
      req('symbol', VARCHAR),
      req('side', VARCHAR),
      req('entry_type', VARCHAR),
      req('entry_price', DOUBLE),
      req('qty', DOUBLE),
      req('take_profit_legs', list(struct(['leg_id', VARCHAR], ['target_price', DOUBLE], ['qty_fraction', DOUBLE], ['status', VARCHAR]))),
      req(
        'stop_loss_leg',
        struct(
          ['stop_price', DOUBLE],
          ['trigger_type', VARCHAR],
          ['trailing_config', struct(['trail_type', VARCHAR], ['trail_value', DOUBLE], ['activation_price', DOUBLE])],
          ['status', VARCHAR],
        ),
      ),
      req('state_machine_status', VARCHAR),
      opt('gas_estimate', DOUBLE),
      req('created_at', TIMESTAMP),
    ],
    checks: [
      "side IN ('BUY', 'SELL')",
      "entry_type IN ('MARKET', 'LIMIT', 'STOP_LIMIT')",
      "state_machine_status IN ('IDLE', 'ENTRY_SUBMITTED', 'ENTRY_FILLED', 'BRACKETS_ACTIVE', 'CLOSED', 'REJECTED')",
      'qty > 0',
      'gas_estimate IS NULL OR gas_estimate >= 0',
    ],
    primaryKey: ['order_id'],
  },
  PortfolioPosition: {
    table: PRIMITIVE_TABLES.PortfolioPosition,
    columns: [
      req('position_id', VARCHAR),
      req('account_id', VARCHAR),
      req('venue', VARCHAR),
      req('asset_class', VARCHAR),
      req('symbol', VARCHAR),
      req('net_qty', DOUBLE),
      req('avg_entry', DOUBLE),
      req('mark_price', DOUBLE),
      req('unrealized_pnl', DOUBLE),
      req('realized_pnl', DOUBLE),
      req('margin_used', DOUBLE),
      req('delta_exposure', DOUBLE),
      req('beta_benchmark', DOUBLE),
    ],
    checks: [ASSET_CLASS_CHECK, 'margin_used >= 0'],
    primaryKey: ['position_id'],
  },
  VerifiedSignal: {
    table: PRIMITIVE_TABLES.VerifiedSignal,
    columns: [
      req('signal_id', VARCHAR),
      req('author_id', VARCHAR),
      req('strategy_hash', VARCHAR),
      req('symbol', VARCHAR),
      req('direction', VARCHAR),
      req('entry_ts', TIMESTAMP),
      req('entry_price', DOUBLE),
      req('stop_price', DOUBLE),
      req('target_price', DOUBLE),
      opt('linked_execution_id', VARCHAR),
      opt('resolution_ts', TIMESTAMP),
      opt('realized_r_multiple', DOUBLE),
      opt('sharpe_contribution', DOUBLE),
      req('reputation_score', DOUBLE),
    ],
    checks: ["direction IN ('LONG', 'SHORT')", 'resolution_ts IS NULL OR resolution_ts >= entry_ts'],
    primaryKey: ['signal_id'],
  },
};

/** DuckDB spelling of a column type. */
export function duckTypeSql(type: DuckType): string {
  switch (type.kind) {
    case 'STRUCT':
      return `STRUCT(${type.fields.map((f) => `${f.name} ${duckTypeSql(f.type)}`).join(', ')})`;
    case 'LIST':
      return `${duckTypeSql(type.item)}[]`;
    default:
      return type.kind;
  }
}

/** `CREATE TABLE IF NOT EXISTS` statement of one primitive's table. */
export function createTableSql(kind: PrimitiveName): string {
  const contract = TABLE_CONTRACTS[kind];
  const lines = [
    ...contract.columns.map((c) => `    ${c.name} ${duckTypeSql(c.type)}${c.nullable ? '' : ' NOT NULL'}`),
    ...contract.checks.map((check) => `    CHECK (${check})`),
    `    PRIMARY KEY (${contract.primaryKey.join(', ')})`,
  ];
  return `CREATE TABLE IF NOT EXISTS ${contract.table} (\n${lines.join(',\n')}\n);`;
}

/** All five `CREATE TABLE` statements in canonical order. */
export function canonicalDdl(): string {
  return PRIMITIVE_NAMES.map(createTableSql).join('\n\n');
}
