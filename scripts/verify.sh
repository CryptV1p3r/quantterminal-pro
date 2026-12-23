#!/usr/bin/env bash
# Runs every verification gate of the monorepo. A step is only "done" when this passes.
#
#   bash scripts/verify.sh            # everything
#   QT_SKIP_E2E=1 bash scripts/verify.sh   # skip Playwright (no Chrome available)
#
# Gates: no keys, tokens or passwords in any file (scripts/check_secrets.py),
# rustfmt, clippy (-D warnings), cargo check --release, cargo test, wasm32 build check,
# sample marketplace modules (fmt, clippy, byte-identical rebuild), indicator, quant-check,
# order flow, risk and social reference fixtures reproducible from TA-Lib / NumPy / SciPy /
# plain Python, ruff, mypy --strict, pytest (incl. the
# PyO3 indicator engine against the references, Rust<->DuckDB Parquet and TypeScript<->Python
# interchange round trips), wasm-bindgen build, napi-rs addon build, tsc --noEmit, vitest (incl.
# WASM and native-addon parity with the references and with each other, and the TypeScript
# lake), pinned DuckDB-WASM extensions, vite build, Playwright E2E (incl. the browser lake: OPFS
# persistence, offline extensions, CSV/Parquet/Arrow downloads and imports), and the Phase 2
# OMS: pytest over the bracket engine, every venue adapter, the API and the Python <-> TypeScript
# dYdX daemon integration, plus the daemon's tsc and vitest (in the pnpm -r steps). Phase 6 adds
# the Tauri v2 desktop shell (fmt, clippy, a release build that embeds the web app, and a
# WebDriver smoke test under xvfb), Playwright specs for multiplayer rooms, the social ledger,
# the marketplace and copy trading, the mobile workstation and offline PWA mode, and the
# self-test of the local launcher (scripts/start.sh). Phase 7 adds the live-feed fixtures
# (recorded-format Binance and Hyperliquid sessions, reproducible from plain Python), vitest
# of the TypeScript live core, pytest of the Python live bar feed and the OMS [live] feeder
# against local venue replays, and the Playwright live chart and order flow spec.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

# Every cargo invocation (including the one pytest makes) shares one flag set and one cache.
export RUSTFLAGS="-D warnings"
export QT_REQUIRE_CROSS_LANGUAGE=1

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

# First, and before anything is built: a finding names the place, never the value.
step "Secrets: no keys, tokens or passwords in the repository"
uv run --quiet --no-project scripts/check_secrets.py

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

# The sample marketplace modules are a separate no_std workspace built for wasm32 only.
step "Creator modules: fmt, clippy (wasm32), reproducible build"
cargo fmt --manifest-path crates/creator-modules/Cargo.toml --all --check
cargo clippy --manifest-path crates/creator-modules/Cargo.toml --target wasm32-unknown-unknown -- -D warnings
bash scripts/build-creator-modules.sh

# The desktop shell is its own Cargo workspace (Tauri pulls in WebKitGTK on Linux). Without the
# custom-protocol feature it builds the dev configuration, which does not need apps/web/dist.
step "Desktop shell (Tauri v2): fmt, clippy"
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all --check
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings

step "Reference fixtures: regenerate and require no diff"
uv run --quiet scripts/reference/indicator_fixtures.py
uv run --quiet scripts/reference/quant_fixtures.py
uv run --quiet scripts/reference/orderflow_fixtures.py
uv run --quiet scripts/reference/risk_fixtures.py
uv run --quiet scripts/reference/social_fixtures.py
uv run --quiet scripts/reference/live_fixtures.py
git diff --exit-code -- fixtures/indicators fixtures/quant fixtures/orderflow fixtures/risk \
  fixtures/social fixtures/marketplace fixtures/live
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
uv run pytest scripts/tests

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

step "Desktop shell: release build embedding the web app"
cargo build --release --features tauri/custom-protocol \
  --manifest-path apps/desktop/src-tauri/Cargo.toml

if [[ "${QT_SKIP_E2E:-0}" == "1" ]]; then
  step "E2E skipped (QT_SKIP_E2E=1): Playwright, desktop smoke test, launcher self-test"
else
  step "Web: Playwright E2E"
  pnpm --filter @quantterminal/web e2e

  step "Desktop shell: WebDriver smoke test (offline bundle, WASM backtest, lake persistence)"
  if [[ -n "${DISPLAY:-}" ]]; then
    node apps/desktop/e2e/smoke.ts
  else
    xvfb-run -a node apps/desktop/e2e/smoke.ts
  fi

  # The launcher writes its token, configuration and databases into a fresh home on spare ports.
  step "Launcher: scripts/start.sh --self-test (OMS, web workstation, both MCP servers)"
  launcher_home="$(mktemp -d)"
  QT_HOME="$launcher_home" QT_OMS_PORT=18710 QT_WEB_PORT=14173 QT_MCP_PORT=18711 \
    QT_OMS_MCP_PORT=18712 bash scripts/start.sh --self-test
  rm -rf "$launcher_home"
fi

printf '\n\033[1;32mAll gates passed in %s\033[0m\n' "$ROOT"
