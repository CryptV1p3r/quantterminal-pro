#!/usr/bin/env bash
# Runs every verification gate of the monorepo. A step is only "done" when this passes.
#
#   bash scripts/verify.sh            # everything
#   QT_SKIP_E2E=1 bash scripts/verify.sh   # skip Playwright (no Chrome available)
#
# Gates: rustfmt, clippy (-D warnings), cargo check --release, cargo test, wasm32 build check,
# indicator, quant-check and order flow reference fixtures reproducible from TA-Lib / NumPy /
# SciPy / plain Python, ruff, mypy --strict, pytest (incl. the
# PyO3 indicator engine against the references, Rust<->DuckDB Parquet and TypeScript<->Python
# interchange round trips), wasm-bindgen build, napi-rs addon build, tsc --noEmit, vitest (incl.
# WASM and native-addon parity with the references and with each other, and the TypeScript
# lake), pinned DuckDB-WASM extensions, vite build, Playwright E2E (incl. the browser lake: OPFS
# persistence, offline extensions, CSV/Parquet/Arrow downloads and imports), and the Phase 2
# OMS: pytest over the bracket engine, every venue adapter, the API and the Python <-> TypeScript
# dYdX daemon integration, plus the daemon's tsc and vitest (in the pnpm -r steps).
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

# Every cargo invocation (including the one pytest makes) shares one flag set and one cache.
export RUSTFLAGS="-D warnings"
export QT_REQUIRE_CROSS_LANGUAGE=1

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

step "Rust: fmt"
cargo fmt --all --check

step "Rust: clippy (all targets, warnings are errors)"
cargo clippy --workspace --all-targets -- -D warnings

step "Rust: cargo check --release"
cargo check --workspace --release --all-targets

step "Rust: cargo test"
cargo test --workspace

step "Rust: wasm32 build check (browser feature set)"
cargo check -p quant-core --target wasm32-unknown-unknown --no-default-features --features wasm

step "Reference fixtures: regenerate and require no diff"
uv run --quiet scripts/reference/indicator_fixtures.py
uv run --quiet scripts/reference/quant_fixtures.py
uv run --quiet scripts/reference/orderflow_fixtures.py
uv run --quiet scripts/reference/risk_fixtures.py
git diff --exit-code -- fixtures/indicators fixtures/quant fixtures/orderflow fixtures/risk
test -z "$(git ls-files --others --exclude-standard fixtures)"

step "Python: sync"
uv sync --frozen

# pytest drives the TypeScript SDK for the cross-language interchange tests.
step "TypeScript: install"
pnpm install --frozen-lockfile

# pytest compares Python reports with the native Node addon, so both bindings are built first.
step "WASM: build JS bindings for packages/quant-wasm"
bash scripts/build-wasm.sh

step "Node: build the native addon for packages/quant-node (napi-rs)"
bash scripts/build-node.sh

step "Python: ruff"
uv run ruff check
uv run ruff format --check

step "Python: mypy --strict"
uv run mypy

step "Python: pytest"
uv run pytest packages/sdk-python

# The OMS suite includes the cross-language tests against the TypeScript dYdX daemon.
step "OMS: pytest (engine, venues, API, server, daemon integration)"
uv run pytest services/oms-engine

step "TypeScript: tsc --noEmit"
pnpm -r typecheck

step "TypeScript: vitest"
pnpm -r test

step "Web: DuckDB-WASM extensions (fetch if missing, verify pinned sha256)"
bash scripts/fetch-duckdb-extensions.sh

step "Web: production build"
pnpm --filter @quantterminal/web build

if [[ "${QT_SKIP_E2E:-0}" == "1" ]]; then
  step "Web: Playwright E2E skipped (QT_SKIP_E2E=1)"
else
  step "Web: Playwright E2E"
  pnpm --filter @quantterminal/web e2e
fi

printf '\n\033[1;32mAll gates passed in %s\033[0m\n' "$ROOT"
