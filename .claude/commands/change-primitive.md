---
description: Change a canonical primitive (add/rename/retype a field or rule) consistently across Rust, TS, Python, DuckDB and fixtures
argument-hint: <primitive> <change description>
---

Apply this change to the canonical primitives: $ARGUMENTS

Follow the contract in CLAUDE.md, in this order, and do not stop until every language agrees:

1. `schemas/duckdb/001_canonical_primitives.sql` (one column per line, CHECKs then PRIMARY KEY).
2. `schemas/README.md` rule table, and `schemas/conformance/<primitive>.json` with valid, invalid
   (exact `{code, field}` issues) and malformed cases covering the change.
3. Rust: `crates/quant-core/src/primitives/*.rs`, `src/schema.rs`, `src/columnar/impls.rs`
   (and `views.rs` if the field is numeric hot-path data).
4. Python: `packages/sdk-python/src/quantterminal/primitives.py` and `schema.py`.
5. TypeScript: `packages/sdk-ts/src/primitives.ts`, `decode.ts`, `validation.ts`,
   `schema/columns.ts`.
6. Bump `SCHEMA_VERSION` in Rust, Python and TypeScript (`packages/sdk-ts/src/lake/arrow.ts`) if
   existing Parquet files become incompatible, and describe the migration.
7. Run `bash scripts/verify.sh` and report the result.
