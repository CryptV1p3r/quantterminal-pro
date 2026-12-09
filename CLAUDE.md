# QuantTerminal Pro: project memory

Open-source, local-first, offline-capable, execution-native quantitative trading workstation and
research OS, built to surpass TradingView. Full product spec: `docs/SPEC.md`.

## Non-negotiables

1. **Zero placeholders** in core computation, data lake and OMS state-machine paths: no `// TODO`,
   `pass`, `unimplemented!()`, stubbed or mock math. If something is out of scope for the current
   phase, leave it out entirely and say so in the phase notes below.
2. **Falsifiable verification gates.** Nothing is "done" until `bash scripts/verify.sh` passes:
   rustfmt, `cargo clippy -D warnings`, `cargo check --release`, `cargo test`, wasm32 check,
   ruff, `mypy --strict`, `pytest`, `tsc --noEmit`, vitest, vite build, Playwright E2E.
   When a gate fails, re-run only the failing gate while fixing, then the full script once.
3. **Security.** Never store or log master wallet private keys. DEX execution uses delegated
   EIP-712 session (agent) keys only. Never commit `.env`, keys, or account data.
4. **Phase order is strict:** 1 Monorepo, primitives, DuckDB/Parquet, Rust/WASM core, Export/SDK →
   2 Server-side OCO/OTO OMS and connectors → 3 1–16 chart parity and 6 quant checks →
   4 Order flow/footprint, custom sessions, NL screener → 5 Agentic chart-to-backtest and risk
   cockpit → 6 Multiplayer, social ledger, marketplace, Tauri/PWA offline shell.

## Repository layout

| Path | What | Status |
| --- | --- | --- |
| `schemas/duckdb/001_canonical_primitives.sql` | Canonical DDL for the 5 primitives (single source of truth) | Phase 1 ✓ |
| `schemas/conformance/*.json` | Shared valid / invalid / malformed fixtures run by Rust, TS and Python | Phase 1 ✓ |
| `crates/quant-core` | Rust 2024 core → native + `wasm32-unknown-unknown`. Primitives, validation, Arrow schemas, columnar encode/decode, zero-copy views, Parquet I/O, wasm-bindgen exports | Phase 1 primitives ✓; indicators, backtester, quant checks pending |
| `packages/sdk-python` (`quantterminal`) | Strict pydantic models, `DataLake` (DuckDB + Parquet import/export) | Phase 1 ✓ |
| `packages/sdk-ts` (`@quantterminal/sdk`) | Types, strict decoders, validators, DuckDB column contract | Phase 1 ✓ |
| `apps/web` | React 19 + Vite 8 + Tailwind v4 + Lightweight Charts **5.3.0** (pinned). Phase 1 shell loads a validated bar export and charts it | Shell ✓; grid/indicators in Phase 3 |
| `apps/desktop` | Tauri v2 shell | Phase 6 (README only) |
| `services/oms-engine` | FastAPI + TS daemon, SQLite WAL bracket state machine | Phase 2 (README only) |
| `.claude/agents/` | Subagents: `rust-quant-engine`, `charting-ui`, `execution-oms`, `qa-verifier` | ✓ |
| `.claude/commands/` | `/verify`, `/change-primitive` | ✓ |

## Canonical data contract (read before touching any primitive)

* Five primitives, field-for-field as SPEC.md §3: `NormalizedBar`, `NormalizedTick`,
  `BracketOrder`, `PortfolioPosition`, `VerifiedSignal`. `trailing_config` lives inside
  `stop_loss_leg` (SPEC.md shape), not at the top level.
* JSON wire format: snake_case keys; unknown keys rejected at every level; optional fields may be
  absent or `null`, encoders omit them.
* Time: UTC everywhere. In-memory/JSON timestamps are integer **epoch ms**, except
  `NormalizedTick.ts_ns` (epoch **ns**, JSON decimal string because it exceeds 2^53, range int64).
  Storage is tz-naive `TIMESTAMP` / `TIMESTAMP_NS` so no engine applies a local zone.
* Prices may be negative (spreads; WTI −37.63 on 2020-04-20). Never add a "price > 0" rule.
* `venue` is a lowercase slug `^[a-z0-9][a-z0-9_.-]*$`; `symbol` has no whitespace.
* Validation returns `{code, field}` issues; codes and rules are listed in `schemas/README.md`.
  Decode errors (shape) and rule violations are deliberately separate.
* Storage boundaries validate: `write_parquet` (Rust), `DataLake.ingest` / `import_parquet`
  (Python) refuse the whole batch if one row is invalid. DuckDB CHECK constraints back this up.
* `STOP_WRONG_SIDE` applies only before the entry fills (`IDLE`, `ENTRY_SUBMITTED`, `REJECTED`);
  after a fill, break-even ratchets and trailing may move the stop past entry.

**Changing a primitive** (use `/change-primitive`): edit the canonical DDL → Rust
(`primitives/*.rs`, `schema.rs`, `columnar/impls.rs`) → Python (`primitives.py`, `schema.py`) →
TS (`primitives.ts`, `decode.ts`, `validation.ts`, `schema/columns.ts`) → fixtures and
`schemas/README.md` → `bash scripts/verify.sh`. The DDL contract tests and the conformance suite
fail in every language until all of them agree.

## Commands

```bash
bash scripts/verify.sh                       # all gates (QT_SKIP_E2E=1 to skip Playwright)
cargo test -p quant-core                     # Rust
cargo check -p quant-core --target wasm32-unknown-unknown --no-default-features --features wasm
cargo build -p quant-core --target wasm32-unknown-unknown --no-default-features --features wasm --profile release-wasm
uv sync && uv run pytest packages/sdk-python # Python (cross-language test shells out to cargo)
pnpm install && pnpm -r typecheck && pnpm -r test
pnpm --filter @quantterminal/web dev         # web shell on :5173
pnpm --filter @quantterminal/web e2e         # Playwright, uses installed Google Chrome
```

## Toolchain (pinned)

Rust 1.97.0 (`rust-toolchain.toml`, adds wasm32 target), Python 3.13 via uv, Node 22 + pnpm 10.28,
TypeScript 6.0 (TS 7 native preview not adopted yet: Vite/vitest plugins target the 6.x API),
DuckDB 2.0 (Python), arrow/parquet crates 60, Lightweight Charts 5.3.0 exactly.

## Gotchas learned

* DuckDB 2.0 Python: use `con.sql(q, params=...).to_arrow_table()` (`fetch_arrow_table` is gone
  on connections), and drain results with `fetchall()`; a half-fetched result blocks the
  connection (`ResourceInUseException`).
* DuckDB marks nested struct/list children nullable, so the Python Arrow schema declares nested
  members nullable; presence is enforced by the models. Rust's decoder ignores child nullability.
* The Rust columnar decoder only performs meaning-preserving conversions (string encodings,
  numeric widening, timestamp units, UTC zones). Never loosen it to parse strings as numbers.
* `uv sync` must run after creating a new package dir or the editable install misses it.
* Playwright runs against system Chrome (`channel: 'chrome'`); set `PLAYWRIGHT_CHANNEL=chromium`
  after `pnpm exec playwright install chromium` where Chrome is absent.

## Phase 1 status

Done: monorepo (Cargo + pnpm + uv workspaces), CLAUDE.md and subagents, the 5 primitives in
Rust/TS/Python with shared conformance suite, DuckDB DDL contract, Rust Arrow/Parquet layer with
zero-copy views, Python DuckDB/Parquet lake (partitioned export, validated import), Rust↔DuckDB
Parquet round trip test, WASM build (≈300 KB), web shell with Playwright E2E.

Remaining Phase 1: Rust indicator library (59+, WASM-exported) and its numerical reference tests;
bulk CSV/Arrow export and the SDK client surfaces (Python `quantterminal` data pull/callbacks,
TS `@quantterminal/sdk` over DuckDB-WASM + OPFS); wasm-bindgen JS package consumed by `apps/web`.

## Subagents

* `rust-quant-engine`: anything in `crates/quant-core` (indicators, backtester, WFA/PBO/DSR,
  Monte Carlo, VaR), numerical accuracy and WASM exports.
* `charting-ui`: `apps/web` rendering, LWC 5.3.0 plugins, Canvas2D/WebGL2 overlays, pane sync.
* `execution-oms`: `services/oms-engine`, bracket state machine, connectors, EIP-712 session keys.
* `qa-verifier`: writing/reviewing tests, reference-value checks, running and triaging gates.
