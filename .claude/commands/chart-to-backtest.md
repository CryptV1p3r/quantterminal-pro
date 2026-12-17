---
description: Turn a plain-English chart idea into a backtested, six-check-validated strategy with signed artifacts
argument-hint: "fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital -> backtest"
---

Run the agentic chart-to-backtest pipeline on the request: $ARGUMENTS

Use the `quantterminal` MCP server (registered in `.mcp.json`; it reads the lake named by
`QT_LAKE`, default `data/lake.duckdb`). If the request is empty, ask for one.

1. `extract_chart_context` with the request (add `symbol`, `venue`, `timeframe`, `start`, `end`
   only when the user named them). If the lake has no matching series, call `lake_instruments`
   and say which series exist; do not guess another market.
2. `detect_pattern` with the run id. Report how many occurrences it found and their forward
   returns.
3. `compile_strategy`. Keep the capital, stop, target and costs the request gave; otherwise keep
   the defaults and say what they are.
4. `run_backtest`. Report return, max drawdown, Sharpe, trades and win rate exactly as returned.
5. `run_6_quant_checks`. List each check with its figure and threshold (WFE > 0.60, PBO < 0.25,
   deflated Sharpe > 1.0 with p < 0.05, profitable under 1x/2x/3x costs, no sensitivity drop
   over 40 %, Monte Carlo ruin <= 1 % and p99 drawdown <= 50 %).
6. `emit_artifacts`, then `verify_certificate` with `reproduce: true`.

Finish with the run directory and its files (snapshot Parquet, strategy JSON and typed script,
equity/drawdown curves, sensitivity heatmap, signed certificate). Never invent numbers, and
never call a strategy fit to trade unless all six checks passed. Do not place orders: graduation
to the OMS is the user's decision (`quantterminal-oms` tools, paper venues unless allowed).
