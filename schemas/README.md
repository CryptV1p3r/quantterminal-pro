# Canonical schemas and conformance suite

Everything in QuantTerminal Pro (charting, backtesting, screening, execution) runs on five
primitives: `NormalizedBar`, `NormalizedTick`, `BracketOrder`, `PortfolioPosition` and
`VerifiedSignal`. They are implemented three times (Rust, TypeScript, Python) and stored once
(DuckDB tables and Parquet files). This folder is what keeps the three implementations identical.

| Path | What it pins down |
| --- | --- |
| `duckdb/001_canonical_primitives.sql` | Table names, column names, column types, nullability, primary keys, CHECK constraints |
| `conformance/*.json` | Wire format plus validation behaviour, shared by every language's test suite |

## How drift is caught

* **Columns.** Each language declares its column contract in code
  (`crates/quant-core/src/schema.rs`, `packages/sdk-ts/src/schema/columns.ts`,
  `packages/sdk-python/src/quantterminal/schema.py`). Each test suite parses the canonical DDL and
  fails if a single column name, type, nullability flag or key differs.
* **Behaviour.** Each conformance file holds three lists:
  * `valid`: must decode and produce zero validation issues.
  * `invalid`: must decode, then produce exactly the listed `(code, field)` issues, no more and no fewer.
  * `malformed`: must be rejected by the decoder (missing field, wrong JSON type, unknown enum
    value, unknown key, non-integer or out-of-range integer).
* **Storage.** The Python suite imports Parquet written by Rust into the canonical DuckDB
  tables, exports it back from DuckDB, and has Rust read it again. Both directions must
  reproduce the fixtures exactly.

## Wire format

* JSON field names are `snake_case`, exactly as in the TypeScript interfaces of SPEC.md.
* Timestamps are integer epoch **milliseconds**, except `NormalizedTick.ts_ns` which is integer
  epoch **nanoseconds**. Because nanosecond values exceed 2^53, `ts_ns` is serialized as a decimal
  string (`"1733702400123456789"`); decoders also accept a JSON integer. It must fit in a signed
  64-bit integer.
* Optional fields may be absent or `null`; encoders omit them.
* Unknown keys are rejected, at every nesting level.
* All timestamps are UTC. Storage is tz-naive (`TIMESTAMP`, `TIMESTAMP_NS`) so no engine applies a
  local time zone on read.

## Validation rules

Every issue is `{code, field}`. `field` is a path such as `take_profit_legs[1].qty_fraction`.
A numeric field that is not finite yields only `NOT_FINITE`; rules that depend on it are skipped.

### Shared

| Code | Rule |
| --- | --- |
| `EMPTY_STRING` | Identifier fields (`symbol`, `venue`, every `*_id`) must be non-empty. Optional ids, when present, too. |
| `SYMBOL_WHITESPACE` | `symbol` must not contain whitespace. |
| `INVALID_VENUE` | `venue` must be a lowercase slug: `^[a-z0-9][a-z0-9_.-]*$` (`binance`, `cme`, `hyperliquid`). |
| `NOT_FINITE` | Every float must be finite. |
| `NEGATIVE_TIMESTAMP` | Every timestamp must be `>= 0`. |
| `NEGATIVE` / `NOT_POSITIVE` | Field-specific sign rules listed below. |

Prices are never required to be positive: spreads and some futures trade below zero.

### NormalizedBar
* `INVALID_TIMEFRAME`: `timeframe` must match `^[1-9][0-9]*(s|m|h|d|w|M)$` (`M` = calendar month).
* `NEGATIVE`: `volume`, `quote_volume`, `trades_count`, `open_interest` (when present).
* `HIGH_BELOW_BODY` (field `high`): `high >= max(open, close)`.
* `LOW_ABOVE_BODY` (field `low`): `low <= min(open, close)`.

### NormalizedTick
* `NOT_POSITIVE`: `size`.
* `level2_delta`, when present, must carry both `bid_depth_change` and `ask_depth_change` (finite, any sign).

### BracketOrder
* `NOT_POSITIVE`: `qty`, `stop_loss_leg.trailing_config.trail_value`.
* `NEGATIVE`: `gas_estimate`.
* `SELF_PARENT`: `parent_id` must differ from `order_id`.
* `FRACTION_OUT_OF_RANGE`: each `qty_fraction` must be in `(0, 1]`.
* `FRACTIONS_EXCEED_ONE` (field `take_profit_legs`): the left-to-right sum of fractions must be `<= 1 + 1e-9`. Checked only when every fraction is finite.
* `DUPLICATE_LEG_ID`: reported on the later leg.
* `TARGET_WRONG_SIDE`: every take-profit must be strictly in profit (`BUY`: `target > entry`; `SELL`: `target < entry`).
* `STOP_WRONG_SIDE`: before the entry fills (`IDLE`, `ENTRY_SUBMITTED`, `REJECTED`) the stop must be strictly at risk (`BUY`: `stop < entry`; `SELL`: `stop > entry`). After a fill the stop may sit at break-even or beyond, because ratchets and trailing move it there.
* `TRAIL_PERCENT_OUT_OF_RANGE`: a `PERCENT` trail is in percentage points and must be `< 100`.
* `ACTIVATION_WRONG_SIDE`: a trailing activation price must be at or beyond entry in the profit direction.
* `LEG_STATUS_INCONSISTENT` (field = the leg's `status`):
  * `IDLE`, `ENTRY_SUBMITTED`: every leg `PENDING`.
  * `REJECTED`: every leg `PENDING` or `CANCELLED`.
  * `CLOSED`: no leg `PENDING` or `TRIGGERED`.

Note: SPEC.md nests `trailing_config` inside `stop_loss_leg`; the project brief lists it at the top
level. The nested SPEC.md shape is canonical because the trail belongs to the stop.

### PortfolioPosition
* `asset_class` uses the same enumeration as bars.
* `NEGATIVE`: `margin_used`.
* `FLAT_WITH_UNREALIZED_PNL`: a position with `net_qty == 0` must have `unrealized_pnl == 0`.

### VerifiedSignal
* `INVALID_STRATEGY_HASH`: lowercase hex SHA-256, `^[0-9a-f]{64}$`.
* `STOP_WRONG_SIDE` / `TARGET_WRONG_SIDE`: `LONG` needs `stop < entry < target`; `SHORT` needs `target < entry < stop`.
* `RESOLUTION_BEFORE_ENTRY`: `resolution_ts >= entry_ts`.
* `UNRESOLVED_R_MULTIPLE`: `realized_r_multiple` requires `resolution_ts`.
