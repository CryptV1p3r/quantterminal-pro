"""QuantTerminal Pro Rust core (quant-core) compiled as a Python extension.

Series cross as Arrow arrays (anything with ``__arrow_c_array__``, e.g. ``pyarrow.Array``)
without copying. Most callers want ``quantterminal.indicators`` and ``quantterminal.quant``,
which wrap this module.
"""

import pyarrow as pa

def indicator_catalog() -> str:
    """The chart-indicator catalog as JSON."""

def compute_indicator(
    id: str,
    params_json: str,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array | None = None,
) -> list[tuple[str, int, pa.Array]]:
    """Computes catalog indicator ``id``: ``(output name, drawing offset, float64 values)``."""

def volume_profile(
    high: pa.Array, low: pa.Array, volume: pa.Array, rows: int, value_area: float
) -> str:
    """Volume profile as JSON."""

def cumulative_volume_delta(signed_sizes: pa.Array) -> pa.Array:
    """Running sum of aggressor-signed trade sizes."""

def validate_primitive_json(primitive: str, json: str) -> str:
    """Validation issues of one primitive (JSON in, JSON array of ``{code, field}`` out)."""

def canonical_ddl() -> str:
    """The canonical DuckDB DDL."""

def strategy_samples() -> str:
    """The sample strategies as JSON: ``[{id, strategy_hash, spec}]``."""

def strategy_info(spec_json: str) -> str:
    """``{strategy_hash, canonical, defaults, grid_size}`` of a specification, as JSON."""

def backtest_strategy(
    spec_json: str,
    params_json: str,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array | None = None,
    config_json: str = "",
    mode: str = "bars",
) -> str:
    """Backtest of a specification (``mode``: ``bars`` or ``vectorized``) as JSON."""

def backtest_targets(
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    targets: pa.Array,
    ts_open_ms: pa.Array | None = None,
    config_json: str = "",
) -> str:
    """Backtest of a target-exposure series as JSON."""

def backtest_ticks(
    spec_json: str,
    params_json: str,
    ts_ms: pa.Array,
    price: pa.Array,
    size: pa.Array,
    timeframe_ms: int,
    config_json: str = "",
) -> str:
    """Tick-by-tick backtest of a specification, with the aggregated bars, as JSON."""

def validation_config(config_json: str = "") -> str:
    """The full validation settings with defaults filled in, as JSON."""

def validate_strategy(
    spec_json: str,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array | None = None,
    config_json: str = "",
) -> str:
    """The six-check validation report as JSON."""

def walk_forward(trials: list[pa.Array], periods_per_year: float, config_json: str = "") -> str:
    """Walk-forward analysis of trial return series as JSON."""

def probability_of_overfitting(trials: list[pa.Array], config_json: str = "") -> str:
    """Probability of backtest overfitting (CSCV) as JSON."""

def deflated_sharpe(
    returns: pa.Array,
    trials: int,
    trial_sharpe_variance: float,
    periods_per_year: float,
    config_json: str = "",
) -> str:
    """Deflated Sharpe ratio as JSON."""

def monte_carlo(trade_returns: pa.Array, config_json: str = "") -> str:
    """Monte Carlo trade resampling as JSON."""

def seasonals(ts_open_ms: pa.Array, close: pa.Array) -> str:
    """Year x month return matrix and weekday statistics as JSON."""

# -- order flow, sessions and the screener ----------------------------------------------------
# Trades are [ts_ms, price, size, side] and book updates [ts_ms, side, price, size, snapshot],
# float64 arrays (side +1 buy / bid, -1 sell / ask; snapshot 0 or 1).

def classify_trades(
    price: pa.Array, bid: pa.Array | None = None, ask: pa.Array | None = None
) -> str:
    """Lee-Ready trade signs `{side, rule}` as JSON (tick test only without quotes)."""

def prevailing_quotes(book: list[pa.Array], tick_size: float, trade_ts_ms: pa.Array) -> str:
    """Best bid and ask just before each trade time, `{bid, ask}` as JSON."""

def book_snapshots(book: list[pa.Array], tick_size: float, at_ms: pa.Array, depth: int) -> str:
    """The best `depth` levels at each time, as JSON."""

def footprint(trades: list[pa.Array], tick_size: float, config_json: str = "") -> str:
    """Footprint bars with imbalances and stacked imbalance zones, as JSON."""

def trade_profile(
    trades: list[pa.Array], tick_size: float, row_ticks: int = 1, value_area: float = 0.7
) -> str:
    """Volume profile of trades with the bid/ask split, as JSON."""

def delta_bars(trades: list[pa.Array], timeframe_ms: int, reset_ms: pa.Array | None = None) -> str:
    """Cumulative volume delta candles, as JSON."""

def icebergs(
    book: list[pa.Array], trades: list[pa.Array], tick_size: float, config_json: str = ""
) -> str:
    """Iceberg orders, as JSON."""

def absorption(trades: list[pa.Array], tick_size: float, config_json: str = "") -> str:
    """Absorption events, as JSON."""

def orderflow_defaults() -> str:
    """Default footprint, DOM and session settings, as JSON."""

def session_analytics(
    ts_open_ms: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    windows_json: str,
    config_json: str = "",
) -> str:
    """Session VWAP and bands, initial balance, profiles and events, as JSON."""

def screener_compile(query: str, options_json: str = "") -> str:
    """Compiles an English screener query to a DuckDB SQL plan, as JSON."""

def agent_plan(request: str, context_json: str = "") -> str:
    """Parses a chart-to-backtest request against the chart context: the plan, as JSON."""

def agent_resolve(query: str, venue: str, timeframe: str, instruments_json: str) -> str:
    """The lake instrument a request's symbol stands for, as JSON (``null`` when none)."""

def agent_compile(plan_json: str, source_json: str, options_json: str = "") -> str:
    """The plan's strategy, hash, backtest settings and Python script, as JSON."""

def agent_detect(
    plan_json: str,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array,
) -> str:
    """Pattern occurrences, regimes and forward returns, as JSON."""

def agent_run(
    plan_json: str,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array,
    source_json: str,
    options_json: str = "",
) -> str:
    """Steps 2 to 6 of a chart-to-backtest plan on its bars, as JSON."""

def alert_compile(text: str, default_timeframe: str = "1h") -> str:
    """Compiles an English alert rule to its expression tree, as JSON."""

def alert_evaluate(
    rule_json: str,
    ts_open_ms: pa.Array,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    funding: pa.Array | None = None,
    open_interest: pa.Array | None = None,
    trigger: str = "edge",
) -> str:
    """Evaluates a compiled alert rule on bars, as JSON."""

def risk_report(input_json: str, config_json: str = "") -> str:
    """The portfolio risk report, as JSON."""

def risk_scenarios() -> str:
    """The built-in stress scenarios, as JSON."""

def sandbox_inspect(module_bytes: bytes, limits_json: str = "") -> str:
    """Loads and checks a marketplace module: manifest, hash, size and exports, as JSON."""

def sandbox_indicator(
    module_bytes: bytes,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    params_json: str = "",
    limits_json: str = "",
) -> str:
    """Runs an indicator module on bars: its outputs and the fuel used, as JSON."""

def sandbox_audit_indicator(
    module_bytes: bytes,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    params_json: str = "",
    limits_json: str = "",
) -> str:
    """Determinism and repaint audit of an indicator module, as JSON."""

def sandbox_backtest(
    module_bytes: bytes,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array | None = None,
    params_json: str = "",
    config_json: str = "",
    limits_json: str = "",
) -> str:
    """Backtests a strategy module: the backtest and the fuel used, as JSON."""

def sandbox_validate(
    module_bytes: bytes,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array | None = None,
    config_json: str = "",
    limits_json: str = "",
) -> str:
    """Runs the six checks on a strategy module: the validation report, as JSON."""

def social_reputation(input_json: str, config_json: str = "") -> str:
    """An author's reputation from resolved calls, as JSON."""

def social_sharpe_contributions(r: list[float]) -> str:
    """Leave-one-out Sharpe contributions of R multiples, as JSON."""

def social_screen(post_json: str, config_json: str = "") -> str:
    """Screens a call for spam and pump-and-dump patterns, as JSON."""

def track_record(points_json: str) -> str:
    """Performance of an account history, as JSON."""

def script_check(source: str) -> str:
    """Reads a chart script: settings, plots, alert conditions and diagnostics, as JSON."""

def script_reference() -> str:
    """The language of chart scripts: functions, variables and constants, as JSON."""

def script_run(
    source: str,
    options_json: str,
    ts_open_ms: pa.Array,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
) -> tuple[str, pa.Array, pa.Array]:
    """Runs a chart script: the summary as JSON, the number columns of all plots one after the
    other (float64) and the colour columns (uint32, 0xRRGGBBAA)."""
