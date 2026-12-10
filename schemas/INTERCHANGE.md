# File interchange (export and import)

Every QuantTerminal Pro export holds the rows of **one** primitive with its canonical columns
(`schemas/duckdb/001_canonical_primitives.sql`), named exactly as in the DDL. The Python SDK
(`quantterminal.interchange`, `DataLake.export` / `import_file`) and the TypeScript lake
(`@quantterminal/sdk`) write and read the same files; tests in both languages pin the details
below.

## Formats

| Format | Written as | Metadata |
| --- | --- | --- |
| Parquet | canonical Arrow types, ZSTD by default (`snappy`, `gzip`, `uncompressed`) | `quantterminal.primitive` (type name, e.g. `NormalizedBar`) and `quantterminal.schema_version` (`1`) key-value metadata, as the Rust writer stamps |
| Arrow IPC | the IPC **file** format (Feather v2, `.arrow`), uncompressed by default (`zstd`, `lz4`) | the same two keys on the schema metadata |
| CSV | RFC 4180, comma, `"` quote doubled to escape, header row; `.csv`, `.csv.gz`, `.csv.zst` | none |

### CSV text conventions

* Millisecond timestamps: `2024-12-09T00:00:00.000Z`. `ts_ns`: nine fraction digits,
  `2024-12-09T00:00:00.123456789Z`. Always UTC.
* Floats: the shortest text that parses back to the same double (`0.30000000000000004`,
  `97288.0`, `1e-07`, `1.2345678901234568e+17`). Integers in plain decimal.
* Nested columns (`level2_delta`, `take_profit_legs`, `stop_loss_leg`) are compact JSON with
  every member present (`null` for absent optionals), e.g.
  `"{""bid_depth_change"":-12.0,""ask_depth_change"":3.0}"`.
* NULL is an empty unquoted field. An empty string is `""` and stays an empty string on import
  (the validators then reject it where a value is required).

Import is lenient about spelling, never about meaning:

* timestamps may also be integer epochs (milliseconds; nanoseconds for `ts_ns`), use a space
  instead of `T`, omit the fraction, or omit `Z` (still UTC). Sub-millisecond digits in a
  millisecond column are an error, not a truncation;
* columns may come in any order; unknown columns are ignored; absent **nullable** columns are
  NULL; an absent required column is an error;
* a bad field is reported with its file, 0-based data row, column, value and the expected form.
  Integers must be written as integers (`1.5` is not rounded). Unknown keys inside nested JSON
  are rejected.

## Partitioned exports

With partition keys the destination is a directory in hive layout:

```
bars/venue=binance/date=2024-12-09/data_0.parquet      # Parquet and CSV (data_0.csv[.gz|.zst])
bars/venue=binance/date=2024-12-09/part-0.arrow        # Arrow IPC
```

* Keys are string or integer columns of the primitive, or the derived calendar keys `year`
  (`2024`), `month` (`12`), `day` (`09`) and `date` (`2024-12-09`) of the primitive's time column
  in UTC: `ts_open` (bars), `ts_ns` (ticks), `created_at` (orders), `entry_ts` (signals).
  Positions have no time column.
* Partition columns are written only in directory names. Values are URL-encoded
  (`BTC/USDT` → `symbol=BTC%2FUSDT`, `%` → `%25`) and read back as **text**, so `symbol=0700`
  stays `"0700"`.
* Derived calendar keys are ignored on import; canonical keys (`venue=binance`) are restored.

## Filters

Exports and reads take the same filters, combined with AND: `symbols` and `venues` (membership;
an empty list matches nothing), `start_ms <= time < end_ms` on the time column above (epoch
milliseconds), and a SQL `where` predicate with `?` parameters.

## TypeScript and the browser

The TypeScript lake (`DataLake.export` / `importFile` / `readFile` in `@quantterminal/sdk`, on
native DuckDB via `@quantterminal/sdk/node` or DuckDB-WASM via `@quantterminal/sdk/duckdb-wasm`)
works on single files held in memory: it returns `{ fileName, mimeType, rows, bytes }` and takes
bytes back, so partitioned (directory) exports come from the Python SDK. Its Arrow IPC is written by
apache-arrow and is uncompressed only; Parquet and CSV support the same codecs as Python. Filters
use camelCase (`startMs`, `endMs`). For the same rows, the TypeScript and Python CSV exports are
byte-identical, and each SDK loads the other's Parquet, CSV and Arrow files (pytest checks both
directions).

## Safety

* Exports are written to a hidden sibling (`.name.qt-<id>.tmp`) and moved into place, so a failed
  export leaves nothing behind. An existing destination is replaced only on request, and a
  directory only if it holds nothing but hive directories of data files.
* Imports refuse files stamped as another primitive or another schema version, and by default
  validate every row against the full rule set before anything is stored. A rejected file stores
  nothing.
