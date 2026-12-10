# QuantTerminal Pro

Open-source, local-first, offline-capable, execution-native quantitative trading workstation and
research operating system. See [`docs/SPEC.md`](docs/SPEC.md) for the product spec and
[`CLAUDE.md`](CLAUDE.md) for architecture, conventions and phase status.

## Monorepo

| Path | Language | Purpose |
| --- | --- | --- |
| `crates/quant-core` | Rust → native + WASM | Primitives, validation, Arrow/Parquet, indicators, backtests, the six validation checks, seasonals |
| `crates/quant-py`, `crates/quant-node` | Rust | PyO3 and napi-rs bindings of the core |
| `packages/sdk-python` | Python | `quantterminal`: models, DuckDB/Parquet data lake, quant API, strategy builder, market data loaders |
| `packages/sdk-ts` | TypeScript | `@quantterminal/sdk`: types, decoders, validators, DuckDB lake, market tables |
| `packages/quant-wasm`, `packages/quant-node` | TypeScript | The core for browsers and Node |
| `apps/web` | React 19 / Vite | Workstation: 1–16 synchronized charts, drawings, replay, Strategy Tester with the six checks, heatmaps, seasonals, fundamentals, macro calendar |
| `services/oms-engine` | Python | `quantterminal_oms`: server-side OCO/OTO bracket OMS, venue adapters, paper engine |
| `services/oms-engine/daemon` | TypeScript | dYdX v4 execution daemon with permissioned trading keys |
| `schemas/` | SQL / JSON | Canonical DuckDB DDL and cross-language conformance fixtures |

## Quick start

Requirements: Rust (pinned by `rust-toolchain.toml`), [uv](https://docs.astral.sh/uv/),
Node 22 with pnpm 10, Google Chrome for E2E.

```bash
uv sync
pnpm install
bash scripts/verify.sh
```
