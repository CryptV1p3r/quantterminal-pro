# QuantTerminal Pro

Open-source, local-first, offline-capable, execution-native quantitative trading workstation and
research operating system. See [`docs/SPEC.md`](docs/SPEC.md) for the product spec and
[`CLAUDE.md`](CLAUDE.md) for architecture, conventions and phase status.

## Monorepo

| Path | Language | Purpose |
| --- | --- | --- |
| `crates/quant-core` | Rust → native + WASM | Primitives, validation, Arrow/Parquet, indicators and candlestick patterns, backtests, the six validation checks, seasonals, order flow, sessions, screener, chart-to-backtest pipeline, alert compiler, portfolio risk |
| `crates/quant-py`, `crates/quant-node` | Rust | PyO3 and napi-rs bindings of the core |
| `packages/sdk-python` | Python | `quantterminal`: models, DuckDB/Parquet data lake, quant API, strategy builder, market data loaders, chart-to-backtest runs with signed certificates, risk, MCP server |
| `packages/sdk-ts` | TypeScript | `@quantterminal/sdk`: types, decoders, validators, DuckDB lake, market tables, certificate verification |
| `packages/quant-wasm`, `packages/quant-node` | TypeScript | The core for browsers and Node |
| `apps/web` | React 19 / Vite | Workstation: 1–16 synchronized charts, drawings, replay, Strategy Tester with the six checks, heatmaps, seasonals, fundamentals, macro calendar, order flow, sessions, screener, chart-to-backtest, smart alerts, risk cockpit |
| `services/oms-engine` | Python | `quantterminal_oms`: server-side OCO/OTO bracket OMS, venue adapters, paper engine, screener and smart alerts with Alert → Bracket hooks, Web Push, MCP server |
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

## Claude Code

`.mcp.json` registers two MCP servers: `quantterminal` (the lake, pattern detector, strategy
compiler, backtester, six checks, alerts and risk; set `QT_LAKE` to a lake file) and
`quantterminal-oms` (brackets, positions and smart alerts on a running OMS at `QT_OMS_URL`, with
its token in `QT_OMS_TOKEN` or a mode-600 file named by `QT_OMS_TOKEN_FILE`; paper venues only
unless started with `--allow-live`). `/chart-to-backtest fetch BTC 1h data -> find bullish
engulfing -> build a strategy with $1,000 capital -> backtest` runs the whole pipeline and
leaves a verifiable run directory.
