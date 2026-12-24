---
paths:
  - "crates/**"
  - "packages/quant-wasm/**"
  - "packages/quant-node/**"
  - "scripts/reference/**"
  - "apps/web/src/screener/**"
  - "apps/web/src/risk/**"
---

# Quant core and its bindings

* The Rust columnar decoder only performs meaning-preserving conversions (string encodings,
  numeric widening, timestamp units, UTC zones). Never loosen it to parse strings as numbers.
* The binding crates have no Rust test harness (`test = false`); pytest and vitest test them
  against the indicator fixtures, and vitest also requires the native addon to agree with the
  WASM build (bit-identical except a few ulps where libm rounds exp/ln/atan differently).
* `crates/quant-node` sets `unsafe_code = "deny"` instead of the workspace `forbid`: napi-rs
  macros wrap their generated FFI glue in `#[allow(unsafe_code)]`. Hand-written unsafe is still
  an error.
* PyO3 must stay on the version `arrow-pyarrow` requires (0.29 for arrow 60); bump them together.
  `crates/quant-py/pyproject.toml` lists `tool.uv.cache-keys` (including `../quant-core/src`) so
  `uv sync` rebuilds the extension after Rust changes; keep that list complete.
* Backtest rules are three-valued: a condition is unknown while its indicators warm up, and only
  a rule that is certainly true trades. With two values `not (rsi > 70)` was true on bar 0.
* quant-core uses `libm` for every transcendental, so WASM and native reports are bit-identical
  (tests compare them). Monte Carlo seeds must stay ≤ 2^53−1 to survive JSON in JavaScript.
* Screener grammar: universe words before the first or after the last `or` alternative scope
  the whole query ("forex with A or B on the 4h chart"); in the middle they are an error.
* Screener error spans are Unicode scalar (code point) indices: slice with `Array.from(text)`,
  not UTF-16 string indices.
* quant-node loads the quant-wasm subpath modules (`agent`, `alerts`, `orderflow`, `risk`,
  `strategy`) as `.ts` through Node type stripping: a value import between them must name the
  `.ts` file (`./agent.ts`); `./agent.js` only resolves under Vite and tsc.
* `alertEvaluate` takes a compiled rule (`alertCompile(...).rule`), never English: the OMS and
  the browser compile first so a stored alert holds text, and evaluation never parses.
* Risk: the Monte Carlo draws use the same xoshiro256** streams in Rust and the NumPy reference,
  so the browser cockpit reproduces `fixtures/risk/risk.json` to 1e-9 (the E2E checks every VaR
  and ES cell). Factors are orthogonalized in order (SPY, QQQ beyond SPY, BTC beyond both).
* OpenBLAS (bundled with NumPy) and its LAPACK pick kernels, blocking and summation order by
  CPU, so the same NumPy call differs in the last bits between machines: the risk fixture
  regenerated on CI runners differed from one written here, first with the default kernels and
  again with `OPENBLAS_CORETYPE=Haswell` pinned. `risk_fixtures.py` therefore calls no BLAS or
  LAPACK: dot products, covariance, correlation, Cholesky, solves and Householder least squares
  are plain Python on `math.fsum`, which gives the same bytes on every CPU. `quant_fixtures.py`
  calls none either (it keeps the Haswell pin and one thread as a guard). Keep new reference
  scripts off `@`, `np.dot`, `np.cov`, `np.corrcoef` and `np.linalg`.
* Screener scan cost is the `g` stage's `arg_max(x, ts_open, N)` heaps (one per series; the
  420-bar close list for RSI(14) is the largest), not the list lambdas. Window functions,
  ordered `list()`, `list_grade_up`, struct heaps and two-pass semi-joins all measured slower.
  One-bar series use the scalar `arg_max`, and conjuncts that need only `g` columns filter in
  the `h` stage's `WHERE` so Wilder/EMA lambdas run on survivors only.
* Sandbox: wasmi is built without its `wat` feature (text-format modules are not accepted, and
  it keeps the WASM build small). `crates/creator-modules` is its own `no_std` workspace so its
  `wasm32` release profile never touches the main workspace; verify.sh rebuilds the sample
  modules and requires the committed bytes.
* Sandbox fuel is metered per call, and the six checks are hundreds of backtests, so a budget per call does not bound an audit:
  `Limits::fuel_total` covers everything one loaded module runs. It is off by default (local use); the OMS always sets it.
* The pump-and-dump screen blocks only with a market-side red flag such as an extreme target;
  hype text alone flags the call (published with `flagged: true`).
