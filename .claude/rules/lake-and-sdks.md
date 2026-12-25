---
paths:
  - "packages/sdk-ts/**"
  - "packages/sdk-python/**"
  - "schemas/**"
  - "crates/quant-core/src/{agent,columnar}/**"
  - "apps/web/src/{data,agent,market}/**"
  - "apps/web/duckdb-extensions.lock.json"
  - "services/oms-engine/src/quantterminal_oms/{alerts,smart_alerts,graduation,export,livefeed,lakelock,mcp_server}.py"
---

# Data lake, SDKs, certificates and MCP servers

* DuckDB 2.0 Python: use `con.sql(q, params=...).to_arrow_table()` (`fetch_arrow_table` is gone
  on connections), and drain results with `fetchall()`; a half-fetched result blocks the
  connection (`ResourceInUseException`).
* DuckDB marks nested struct/list children nullable, so the Python Arrow schema declares nested
  members nullable; presence is enforced by the models. Rust's decoder ignores child nullability.
* DuckDB 2.0 casts JSON to STRUCT strictly: a missing key is an error, so the TS lake sends
  every column and nested member, `null` when absent.
* `@duckdb/duckdb-wasm`'s npm `latest` tag (1.33.1-dev57) does not persist to OPFS; use dev64 or
  newer. Its published worker points at a missing `.map` (harmless Vite dev warning).
* Anything the web shell imports from `packages/sdk-ts/src/lake/lake.ts` drags apache-arrow into
  the main chunk. UI constants (formats, suffixes) live in `lake/formats.ts`.
* DuckDB 2.0.1 cannot take `epoch_ms()` of a `TIMESTAMP_MS` column ("Unimplemented type for
  cast (INT64 -> INT64)"): cast to `TIMESTAMP` first. DuckDB 2.0 Python's relation `.arrow()`
  returns a `RecordBatchReader`; use `.to_arrow_table()`.
* Market CSV times: text with an offset or `Z` goes through `TIMESTAMPTZ` (absolute); text
  without one is UTC; digits are epoch ms. Never cast offset text straight to `TIMESTAMP` (DuckDB
  drops the offset).
* DuckDB-WASM crashes ("memory access out of bounds") on one multi-megabyte JSON parameter
  (about 6,000 bars). `DataLake` sends wire JSON in pieces of at most `INGEST_CHUNK_CHARS`
  inside one transaction (rolled back whole) and serializes its writes; subscribers hear once,
  after the commit. The WASM engine caches 32 prepared statements per connection: a repeated
  scan skips planning (screener repeats ~25 ms vs ~100 ms cold on 12,000 bars).
* A read-only DuckDB connection can still create TEMP tables: the Python screener gives a
  read-only lake empty TEMP market tables, so joins match nothing instead of failing. A
  read-write connection in the same process blocks a read-only open (the OMS reports it as an
  alert error event).
* `packages/sdk-ts/tsconfig.json` needs the DOM lib (`BufferSource` in the quant-wasm sources).
* mcp 2.x (`MCPServer`): a `ToolError` reaches the client as "Error executing tool NAME: …";
  tests match the message after that prefix.
* MCP 2.3 streamable HTTP protects loopback servers from DNS rebinding by default: a foreign
  `Origin` gets 403 and a foreign `Host` 421 (pytest checks both). The OMS MCP server refuses
  `--allow-live` over HTTP (stdio only).
* DNS rebinding protection keeps web pages out, not other programs and users of the computer: over HTTP both servers want a bearer
  token of their own (`mcp_http.py`), and the OMS one refuses to use the OMS token for it, which clients would then hold.
* Certificates sign the payload text the Rust core writes, verbatim (the certificate carries it
  as a string), so no JSON re-serialization can break a signature. WASM and native write
  byte-identical payloads; `verify --reproduce` re-runs the six checks and compares
  `report_sha256`.
* The certificate signing key never enters a run directory, a log or a request: Python reads
  `QT_CERTIFICATE_KEY`, a mode-600 `QT_CERTIFICATE_KEY_FILE` or
  `$XDG_CONFIG_HOME/quantterminal/certificate-ed25519.pem` (created mode 600); the browser keeps
  a non-extractable Ed25519 `CryptoKey` in IndexedDB (in memory when IndexedDB is unavailable).
