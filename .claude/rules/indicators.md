---
paths:
  - "crates/quant-core/src/indicators/**"
  - "crates/quant-core/tests/indicators*.rs"
  - "fixtures/indicators/**"
  - "scripts/reference/indicator_fixtures.py"
  - "apps/web/src/indicators/**"
  - "packages/sdk-python/src/quantterminal/indicators.py"
---

# Indicator library (`crates/quant-core/src/indicators`)

* 133 chart indicators behind one catalog (`indicators::registry::catalog()`, ids like `rsi`,
  `bbands`, `ichimoku`) with typed parameters; `compute(id, params_json, bars)` is what the UI,
  screener and WASM (`computeIndicator`, `indicatorCatalog`) call. Two-series statistics
  (`beta`, `correl`), `volume_profile` and CVD are plain functions.
* Output length always equals input length; `NaN` marks warm-up. Inputs must be finite
  (`NonFiniteInput` otherwise). Bad parameters are errors, short series are all-`NaN`.
* The 73 TA-Lib-family indicators (11 of them candlestick patterns, `cdl_*`, returning `+100`/`-100`/`0`, pinned on `candles.json`) reproduce **TA-Lib 0.8.4** exactly, quirks included: EMA and
  Wilder averages seed with the SMA of the first `n` values; MACD seeds its fast EMA on the slow
  EMA's first bar (APO/PPO do not); ADOSC seeds both EMAs with the first A/D value; ATR/RSI/ADX
  start one bar later than Pine (first true range needs a previous close). `tests/indicators_talib.rs` compares each with
  the `ta-lib` crate itself (a dev-dependency, by TA-Lib's maintainer) at periods 2 to 40 and on random, micro-priced and flat series.
* Never compare averages of prices with `==`, `<` or `>`: two sums of the same prices differ in the last bit, which made MFI and
  Klinger count a still price as a move on 5 to 7 % of 1m candles. `kernels::same` is TA-Lib's band (`1e-14` of the values). Without
  any movement RSI and IMI are the neutral 50, in the screener's SQL and in `ta.rsi` too.
* The 60 TradingView built-ins TA-Lib lacks follow the formulas in their doc comments and are
  pinned by `definitional.json` (plain Python loops whose building blocks are first asserted
  equal to TA-Lib). Ichimoku spans/lagging and Alligator lines are returned **unshifted** with an
  `offset` per output for the chart to apply.
* Every indicator is causal, because the backtester, screener and alerts address the same catalog: a swing point
  (`williams_fractals`, `pivots_high_low`, `zigzag`) stands on the bar that confirms it, with a negative `offset` or
  an `..._age` output that says how far back it belongs. The web app moves it to its own bar for drawing only.
* `technical_ratings` counts 15 averages and 11 oscillators by the rules TradingView publishes; `ratingWord` in the web
  app names its bands. `relative_volume` is the same figure as in alerts and the screener (mean of the bars before).
* **Adding an indicator:** implement it in the right module with a doc comment stating the
  formula and warm-up, add a catalog entry and a `compute` arm, add a reference case to
  `scripts/reference/indicator_fixtures.py` (TA-Lib call, or a naive formula in the
  definitional section), regenerate with `uv run scripts/reference/indicator_fixtures.py`, then
  `cargo test -p quant-core --test indicators`. The tests fail if a catalog id has no reference
  case, and `verify.sh` fails if the committed fixtures differ from a fresh regeneration. A TA-Lib-family id also needs its
  TA-Lib call in `tests/indicators_talib.rs`, which fails without one. Then give it a look in
  `apps/web/src/indicators/looks.ts` (short name, colours, levels); without one it is a plain line per output.
