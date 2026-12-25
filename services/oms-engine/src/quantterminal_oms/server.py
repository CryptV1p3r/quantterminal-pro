"""``quantterminal-oms``: runs the OMS API with the venues of a TOML configuration file.

    quantterminal-oms --config ~/.quantterminal/oms.toml          # serve
    quantterminal-oms --config ~/.quantterminal/oms.toml --check  # validate and list venues

Example configuration (every table under ``[venues]`` is one venue; its key is the venue name
brackets use)::

    [server]
    host = "127.0.0.1"
    port = 8710
    database = "~/.quantterminal/oms.sqlite"
    token_file = "~/.quantterminal/oms.token"  # mode 600; or token_env = "QT_OMS_TOKEN"
    # cors_origins = ["http://localhost:5173"]  # web workstation origins allowed to call the API
    max_active_brackets = 200             # active brackets of one account
    vault = "~/.quantterminal/oms-vault.sqlite"
    vault_key_file = "~/.quantterminal/oms-vault.key"

    [venues.paper]
    kind = "paper"
    live = true                           # fill at live Binance and Hyperliquid prices
    taker_fee = 0.0005                    # state: <database directory>/paper.state.json
    instruments = { "BTC-USDT" = { tick_size = 0.1, lot_size = 0.001, min_qty = 0.001 } }

    [venues.hyperliquid]
    kind = "hyperliquid"                  # trades with agent keys approved by the wallet
    network = "testnet"

    [venues.binance]
    kind = "ccxt"
    exchange = "binanceusdm"
    market_type = "swap"
    account_id = "main"
    api_key_env = "QT_BINANCE_KEY"        # a trade-only key without withdrawal permission
    secret_env = "QT_BINANCE_SECRET"
    sandbox = true

    [venues.ibkr]
    kind = "ibkr"
    host = "127.0.0.1"
    port = 7497
    client_id = 17
    account_id = "DU1234567"

    [venues.ibkr.contracts.ES]
    secType = "FUT"
    symbol = "ES"
    lastTradeDateOrContractMonth = "202703"
    exchange = "CME"
    currency = "USD"

    [venues.tradovate]
    kind = "tradovate"
    environment = "demo"
    account = "DEMO123"
    name_env = "QT_TRADOVATE_NAME"
    password_env = "QT_TRADOVATE_PASSWORD"
    app_id = "QuantTerminal"
    app_version = "0.1.0"
    cid_env = "QT_TRADOVATE_CID"
    sec_env = "QT_TRADOVATE_SEC"
    device_id = "quantterminal-desk-1"

    [venues.dydx]
    kind = "remote"                       # the execution daemon (services/oms-engine/daemon)
    url = "ws://127.0.0.1:8765"
    token_file = "~/.quantterminal/daemon.token"

    [graduation]                          # the lock: strategies trade live only after the 6 checks
    lake = "~/.quantterminal/lake.duckdb" # validate on the server's own bars (optional)
    min_bars = 250
    max_bars = 100000                     # a validation takes at most this many bars
    max_age_days = 90                     # a passing validation must be renewed after this
    allow_inline_bars = true              # the administrator may send bars in the request
    require_strategy_accounts = []        # accounts where every live bracket needs a strategy

    [graduation.validation]               # quant-core settings; omitted fields take defaults
    max_trials = 200
    monte_carlo = { paths = 10000 }

    [graduation.costs."*"]                # fill costs by data venue ("*": any other)
    fee_rate = 0.0005
    spread_bps = 2.0
    slippage_bps = 1.0

    [alerts]                              # screener alerts: English screens re-run on the lake
    lake = "~/.quantterminal/lake.duckdb" # opened read-only for each scan
    default_interval_s = 60
    min_interval_s = 5
    max_alerts = 200
    # webhook_url_env = "QT_ALERT_WEBHOOK_URL"        # https (or http to loopback); a secret
    # webhook_secret_env = "QT_ALERT_WEBHOOK_SECRET"  # HMAC-SHA256 signing key (optional)
    live_actions = false                  # smart alerts send armed brackets to paper venues only

    [alerts.push]                         # Web Push of smart alert events (optional)
    vapid_key_file = "~/.quantterminal/vapid.pem"  # `quantterminal-oms --vapid-keygen PATH`
    subject = "mailto:ops@example.com"    # a contact the push services can reach
    ttl_s = 86400

    [live]                                # Phase 7: keyless live bars into the [alerts] lake
    markets = ["binance:BTCUSDT:1m"]      # streamed always (optional)
    follow_alerts = true                  # also every enabled smart alert on binance/hyperliquid
    backfill_bars = 1000

    # Phase 6: every table below is on by default; `enabled = false` turns one off.
    [collab]                              # multiplayer chart rooms, workspaces, signaling
    workspace_max_age_s = 86400           # offline paper orders older than this expire

    [social]                              # the accountability ledger
    max_fill_age_s = 60                   # a call must be published within this of its fill
    lake = "~/.quantterminal/lake.duckdb" # recent bars for the pump screen (optional)
    market_timeframe = "1h"

    [marketplace]                         # sandboxed creator modules with six-check badges
    audit_symbol = "BTC-USDT"             # the default audit series in the lake
    audit_venue = "binance"
    audit_timeframe = "1d"
    min_paper_trades = 5                  # paper record needed before a strategy goes live
    min_paper_days = 14
    max_paper_drawdown = 0.25
    dispute_window_days = 30
    max_audit_bars = 100000               # an audit reads the latest bars up to this many
    max_fuel = 200000000000               # sandbox fuel of one audit, run or promotion
    max_listings = 50                     # listings of one creator, delisted ones included

    [copy]                                # verified copy trading of marketplace strategies
    mark_every_s = 1.0                    # how often copies are marked for drawdown breakers

    [track_records]                       # read-only verification of live accounts
    flex_attempts = 10

The signal ledger, audit badges and track records are signed with an Ed25519 attestation key,
``server.attestation_key_file`` (default next to the database; created mode 600, never logged
or sent: clients get its public key only).

**Secrets never go in the file.** A secret field ``x`` is given as ``x_env`` (the name of an
environment variable) or ``x_file`` (a file only its owner can read); a literal value is refused.
Master wallet keys are never configured at all: DEX venues trade with delegated keys only
(Hyperliquid agent keys in the vault, dYdX permissioned keys inside the daemon).
"""

from __future__ import annotations

import argparse
import ipaddress
import logging
import os
import re
import stat
import sys
import tomllib
import urllib.parse
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .alerts import AlertSettings, ScreenerAlerts
from .attest import Attestor
from .collab import Collab
from .copytrade import CopyRouter
from .domain import InstrumentSpec, VenueCapabilities
from .engine import MAX_ACTIVE, Engine, now_ms
from .extension import Extension
from .graduation import GraduationLock, GraduationSettings
from .identity import Identity
from .keys import KeyVault, Secret, install_redaction
from .ledger import LedgerSettings, SignalLedger, lake_market
from .livefeed import LiveFeeder, LiveSettings, parse_market
from .marketplace import Marketplace, MarketplaceSettings
from .notify import (
    DEFAULT_PUSH_HOSTS,
    PushNotifier,
    PushSettings,
    generate_vapid_key,
    load_vapid_key,
)
from .paperfeed import PaperFeed, PriceSettings
from .smart_alerts import SmartAlerts
from .store import Store
from .track_records import TrackRecords, TrackRecordSettings
from .venues.base import Venue
from .venues.paper import PaperConfig, PaperVenue
from .workspace import WorkspaceReconciler, WorkspaceSettings

log = logging.getLogger("quantterminal_oms.server")

DEFAULT_CONFIG = "~/.quantterminal/oms.toml"
DEFAULT_PORT = 8710
SECRET_FIELDS = {
    "ccxt": ("api_key", "secret", "password"),
    "tradovate": ("name", "password", "cid", "sec"),
    "remote": ("token",),
}


class ConfigError(Exception):
    """The configuration file is missing something or holds something it must not."""


@dataclass
class ServerSettings:
    host: str = "127.0.0.1"
    port: int = DEFAULT_PORT
    database: Path = field(default_factory=lambda: Path("~/.quantterminal/oms.sqlite"))
    token: Secret | None = None
    vault: Path = field(default_factory=lambda: Path("~/.quantterminal/oms-vault.sqlite"))
    vault_key_file: Path = field(default_factory=lambda: Path("~/.quantterminal/oms-vault.key"))
    cors_origins: tuple[str, ...] = ()
    """Browser origins (the web workstation) allowed to call the API. Empty: none."""
    max_active_brackets: int = MAX_ACTIVE
    attestation_key_file: Path | None = None
    """Ed25519 key signing the ledger, badges and track records (default: beside the
    database, ``oms-attest.pem``)."""


_ORIGIN = re.compile(
    r"^https?://[A-Za-z0-9.\-]+(:\d{1,5})?$|^https?://\[[0-9A-Fa-f:.]+\](:\d{1,5})?$"
    # The Tauri desktop shell's origin on macOS and Linux (Windows uses http://tauri.localhost).
    r"|^tauri://localhost$"
)


def _origins(raw: Mapping[str, Any], where: str) -> tuple[str, ...]:
    value = raw.get("cors_origins", [])
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise ConfigError(f"{where}.cors_origins must be a list of strings")
    for origin in value:
        if origin == "*":
            raise ConfigError(
                f"{where}.cors_origins: '*' would let any web page send orders; list the origins"
            )
        if not _ORIGIN.match(origin):
            raise ConfigError(
                f"{where}.cors_origins: {origin!r} is not an origin like http://localhost:5173"
            )
    return tuple(value)


@dataclass
class Built:
    settings: ServerSettings
    engine: Engine
    venues: dict[str, Venue]
    vault: KeyVault | None
    hyperliquid: Any | None
    """``HyperliquidAgents`` when a Hyperliquid venue is configured."""
    graduation: GraduationLock
    alerts: ScreenerAlerts | None = None
    """Screener alerts, when the configuration has an ``[alerts]`` lake."""
    smart_alerts: SmartAlerts | None = None
    """Smart alerts (same lake), with their Alert -> Bracket hook into ``engine``."""
    push: PushNotifier | None = None
    """Web Push, when ``[alerts.push]`` is configured."""
    identity: Identity | None = None
    collab: Collab | None = None
    extensions: list[Extension] = field(default_factory=list)
    """The signal ledger, marketplace, copy router, track records, workspace reconciler and
    live feeds."""
    live: LiveFeeder | None = None
    """Live bars into the alerts lake, when ``[live]`` is configured."""
    paper_feed: PaperFeed | None = None
    """Live prices of the paper venues with ``live = true``."""
    closers: list[Callable[[], None]] = field(default_factory=list)

    def close(self) -> None:
        """Closes the stores (``--check`` exits without serving)."""
        for close in self.closers:
            close()


# -- reading the file ------------------------------------------------------------------------------


def load(path: str | Path) -> dict[str, Any]:
    file = Path(path).expanduser()
    try:
        with file.open("rb") as handle:
            return tomllib.load(handle)
    except FileNotFoundError:
        raise ConfigError(f"no configuration file at {file}") from None
    except tomllib.TOMLDecodeError as error:
        raise ConfigError(f"{file}: {error}") from None


def _table(raw: Mapping[str, Any], key: str, where: str) -> dict[str, Any]:
    value = raw.get(key, {})
    if not isinstance(value, dict):
        raise ConfigError(f"{where}.{key} must be a table")
    return value


def _str(raw: Mapping[str, Any], key: str, where: str, default: str | None = None) -> str:
    value = raw.get(key, default)
    if not isinstance(value, str) or not value:
        raise ConfigError(f"{where}.{key} must be a non-empty string")
    return value


def _int(raw: Mapping[str, Any], key: str, where: str, default: int | None = None) -> int:
    value = raw.get(key, default)
    if not isinstance(value, int) or isinstance(value, bool):
        raise ConfigError(f"{where}.{key} must be an integer")
    return value


def _float(raw: Mapping[str, Any], key: str, where: str, default: float) -> float:
    value = raw.get(key, default)
    if not isinstance(value, int | float) or isinstance(value, bool):
        raise ConfigError(f"{where}.{key} must be a number")
    return float(value)


def _bool(raw: Mapping[str, Any], key: str, where: str, default: bool) -> bool:
    value = raw.get(key, default)
    if not isinstance(value, bool):
        raise ConfigError(f"{where}.{key} must be true or false")
    return value


def _path(raw: Mapping[str, Any], key: str, where: str, default: Path) -> Path:
    value = raw.get(key)
    return (Path(_str(raw, key, where)) if value is not None else default).expanduser()


def graduation_of(raw: Mapping[str, Any]) -> GraduationSettings:
    """The ``[graduation]`` table, checked against the Rust core's validation settings."""
    from quantterminal import quant

    table = _table(raw, "graduation", "")
    where = "graduation"
    known = {
        "lake",
        "min_bars",
        "max_bars",
        "max_age_days",
        "allow_inline_bars",
        "require_strategy_accounts",
        "validation",
        "costs",
    }
    unknown = sorted(set(table) - known)
    if unknown:
        raise ConfigError(f"{where} has unknown keys: {', '.join(unknown)}")
    validation = _table(table, "validation", where)
    costs = _table(table, "costs", where)
    try:
        quant.validation_config(validation)
        for venue, venue_costs in costs.items():
            if not isinstance(venue_costs, dict):
                raise ConfigError(f"{where}.costs.{venue} must be a table")
            quant.validation_config({"backtest": {"costs": venue_costs}})
    except ValueError as error:
        raise ConfigError(f"{where}: {error}") from None
    accounts = table.get("require_strategy_accounts", [])
    if not isinstance(accounts, list) or not all(isinstance(a, str) for a in accounts):
        raise ConfigError(f"{where}.require_strategy_accounts must be a list of account ids")
    max_age = table.get("max_age_days", 90.0)
    if max_age is not None and (
        not isinstance(max_age, int | float) or isinstance(max_age, bool) or max_age <= 0
    ):
        raise ConfigError(f"{where}.max_age_days must be a positive number")
    min_bars = _int(table, "min_bars", where, 250)
    if min_bars < 2:
        raise ConfigError(f"{where}.min_bars must be at least 2")
    max_bars = _int(table, "max_bars", where, max(min_bars, GraduationSettings.max_bars))
    if max_bars < min_bars:
        raise ConfigError(f"{where}.max_bars must be at least min_bars")
    return GraduationSettings(
        validation=validation,
        costs=costs,
        min_bars=min_bars,
        max_bars=max_bars,
        max_age_days=None if max_age is None else float(max_age),
        allow_inline_bars=_bool(table, "allow_inline_bars", where, True),
        lake=_path(table, "lake", where, Path()) if "lake" in table else None,
        require_strategy_accounts=frozenset(accounts),
    )


def _live_url(table: Mapping[str, Any], key: str, where: str, default: str, secure: str) -> str:
    value = _str(table, key, where, default)
    parsed = urllib.parse.urlsplit(value)
    plain = {"wss": "ws", "https": "http"}[secure]
    loopback = parsed.scheme == plain and _is_loopback(parsed.hostname or "")
    if not parsed.hostname or not (parsed.scheme == secure or loopback):
        raise ConfigError(f"{where}.{key} must be a {secure}:// URL ({plain}:// only to loopback)")
    return value


def live_of(raw: Mapping[str, Any], alerts: AlertSettings | None) -> LiveSettings | None:
    """The ``[live]`` table (``None`` without one or with ``enabled = false``)."""
    if "live" not in raw:
        return None
    table = _table(raw, "live", "")
    where = "live"
    urls = ("binance_ws", "binance_rest", "hyperliquid_ws", "hyperliquid_info")
    _known(table, where, {"markets", "follow_alerts", "backfill_bars", "refresh_s", *urls})
    if not _enabled(table, where):
        return None
    if alerts is None or alerts.lake is None:
        raise ConfigError(f"{where} writes bars into the [alerts] lake: configure [alerts] lake")
    markets_raw = table.get("markets", [])
    if not isinstance(markets_raw, list) or not all(isinstance(m, str) for m in markets_raw):
        raise ConfigError(f"{where}.markets must be a list of strings like 'binance:BTCUSDT:1m'")
    try:
        markets = tuple(parse_market(m) for m in markets_raw)
    except ValueError as error:
        raise ConfigError(f"{where}.markets: {error}") from None
    backfill = _int(table, "backfill_bars", where, 1000)
    if not 1 <= backfill <= 1000:
        raise ConfigError(f"{where}.backfill_bars must be 1..1000")
    refresh = _float(table, "refresh_s", where, 5.0)
    if refresh < 0.1:
        raise ConfigError(f"{where}.refresh_s must be at least 0.1")
    defaults = LiveSettings()
    return LiveSettings(
        markets=markets,
        follow_alerts=_bool(table, "follow_alerts", where, True),
        backfill_bars=backfill,
        refresh_s=refresh,
        binance_ws=_live_url(table, "binance_ws", where, defaults.binance_ws, "wss"),
        binance_rest=_live_url(table, "binance_rest", where, defaults.binance_rest, "https"),
        hyperliquid_ws=_live_url(table, "hyperliquid_ws", where, defaults.hyperliquid_ws, "wss"),
        hyperliquid_info=_live_url(
            table, "hyperliquid_info", where, defaults.hyperliquid_info, "https"
        ),
    )


def alerts_of(
    raw: Mapping[str, Any], environ: Mapping[str, str] = os.environ
) -> AlertSettings | None:
    """The ``[alerts]`` table (``None`` without one)."""
    if "alerts" not in raw:
        return None
    table = _table(raw, "alerts", "")
    where = "alerts"
    known = {
        "lake",
        "default_interval_s",
        "min_interval_s",
        "max_alerts",
        "webhook_timeout_s",
        "keep_events",
        "live_actions",
        "push",
        *(f"webhook_{k}{s}" for k in ("url", "secret") for s in ("", "_env", "_file")),
    }
    unknown = sorted(set(table) - known)
    if unknown:
        raise ConfigError(f"{where} has unknown keys: {', '.join(unknown)}")
    if "lake" not in table:
        raise ConfigError(f"{where}.lake must name the DuckDB lake the alerts scan")
    minimum = _float(table, "min_interval_s", where, 5.0)
    if minimum < 1.0:
        raise ConfigError(f"{where}.min_interval_s must be at least 1")
    default = _float(table, "default_interval_s", where, 60.0)
    if default < minimum:
        raise ConfigError(f"{where}.default_interval_s must be at least min_interval_s")
    max_alerts = _int(table, "max_alerts", where, 200)
    keep = _int(table, "keep_events", where, 10_000)
    timeout = _float(table, "webhook_timeout_s", where, 10.0)
    if max_alerts < 1 or keep < 1 or timeout <= 0:
        raise ConfigError(f"{where}: max_alerts, keep_events and webhook_timeout_s must be > 0")
    url = read_secret(table, "webhook_url", where, environ=environ, required=False)
    signing = read_secret(table, "webhook_secret", where, environ=environ, required=False)
    if url is not None:
        parsed = urllib.parse.urlsplit(url.reveal())
        plain_http = parsed.scheme == "http" and _is_loopback(parsed.hostname or "")
        if not (parsed.scheme == "https" or plain_http) or not parsed.hostname:
            # Never echo the URL: it usually carries the receiver's token.
            raise ConfigError(f"{where}: the webhook URL must be https (or http to loopback)")
    elif signing is not None:
        raise ConfigError(f"{where}: webhook_secret is set but there is no webhook_url")
    return AlertSettings(
        lake=_path(table, "lake", where, Path()),
        default_interval_s=default,
        min_interval_s=minimum,
        max_alerts=max_alerts,
        webhook_url=url,
        webhook_secret=signing,
        webhook_timeout_s=timeout,
        keep_events=keep,
        live_actions=_bool(table, "live_actions", where, False),
        push=push_of(table, environ),
    )


def push_of(
    alerts: Mapping[str, Any], environ: Mapping[str, str] = os.environ
) -> PushSettings | None:
    """The ``[alerts.push]`` table (``None`` without one)."""
    if "push" not in alerts:
        return None
    table = _table(alerts, "push", "alerts")
    where = "alerts.push"
    known = {
        "subject",
        "ttl_s",
        "urgency",
        "timeout_s",
        "push_hosts",
        "max_subscriptions",
        *(f"vapid_key{s}" for s in ("", "_env", "_file")),
    }
    unknown = sorted(set(table) - known)
    if unknown:
        raise ConfigError(f"{where} has unknown keys: {', '.join(unknown)}")
    key = read_secret(table, "vapid_key", where, environ=environ)
    assert key is not None
    try:
        load_vapid_key(key)
    except ValueError as error:
        raise ConfigError(f"{where}: {error}") from None
    subject = _str(table, "subject", where)
    if not (subject.startswith("mailto:") or subject.startswith("https://")):
        raise ConfigError(f"{where}.subject must be a mailto: or https: contact (RFC 8292)")
    ttl = _int(table, "ttl_s", where, 86_400)
    if not 0 <= ttl <= 28 * 86_400:
        raise ConfigError(f"{where}.ttl_s must be between 0 and 28 days")
    urgency = _str(table, "urgency", where, "high")
    if urgency not in ("very-low", "low", "normal", "high"):
        raise ConfigError(f"{where}.urgency must be very-low, low, normal or high")
    hosts = table.get("push_hosts", list(DEFAULT_PUSH_HOSTS))
    if not (isinstance(hosts, list) and hosts and all(isinstance(h, str) and h for h in hosts)):
        raise ConfigError(f"{where}.push_hosts must list push service host names")
    timeout = _float(table, "timeout_s", where, 10.0)
    limit = _int(table, "max_subscriptions", where, 50)
    if timeout <= 0 or limit < 1:
        raise ConfigError(f"{where}: timeout_s and max_subscriptions must be > 0")
    return PushSettings(
        vapid_key=key,
        subject=subject,
        ttl_s=ttl,
        urgency=urgency,
        timeout_s=timeout,
        push_hosts=tuple(h.lower() for h in hosts),
        max_subscriptions=limit,
    )


def read_secret(
    raw: Mapping[str, Any],
    key: str,
    where: str,
    *,
    environ: Mapping[str, str] = os.environ,
    required: bool = True,
) -> Secret | None:
    """The secret ``key`` of a table, from ``<key>_env`` or ``<key>_file``; never a literal."""
    if key in raw:
        raise ConfigError(
            f"{where}.{key}: secrets are not kept in the configuration file;"
            f" use {key}_env (an environment variable) or {key}_file (a mode 600 file)"
        )
    env_name = raw.get(f"{key}_env")
    file_name = raw.get(f"{key}_file")
    if env_name is not None and file_name is not None:
        raise ConfigError(f"{where}: give {key}_env or {key}_file, not both")
    if env_name is not None:
        if not isinstance(env_name, str) or not env_name:
            raise ConfigError(f"{where}.{key}_env must name an environment variable")
        value = environ.get(env_name, "")
        if not value:
            raise ConfigError(f"{where}: environment variable {env_name} is not set")
        return Secret(value)
    if file_name is not None:
        if not isinstance(file_name, str) or not file_name:
            raise ConfigError(f"{where}.{key}_file must be a path")
        file = Path(file_name).expanduser()
        try:
            mode = stat.S_IMODE(file.stat().st_mode)
        except FileNotFoundError:
            raise ConfigError(f"{where}: {file} does not exist") from None
        if mode & 0o077:
            raise ConfigError(f"{file} is readable by other users (mode {mode:o}); chmod 600 it")
        value = file.read_text(encoding="utf-8").strip()
        if not value:
            raise ConfigError(f"{where}: {file} is empty")
        return Secret(value)
    if required:
        raise ConfigError(f"{where}: set {key}_env or {key}_file")
    return None


def settings_of(raw: Mapping[str, Any], environ: Mapping[str, str] = os.environ) -> ServerSettings:
    server = _table(raw, "server", "")
    where = "server"
    settings = ServerSettings(
        host=_str(server, "host", where, "127.0.0.1"),
        port=_int(server, "port", where, DEFAULT_PORT),
        database=_path(server, "database", where, ServerSettings().database),
        token=read_secret(server, "token", where, environ=environ, required=False),
        vault=_path(server, "vault", where, ServerSettings().vault),
        vault_key_file=_path(server, "vault_key_file", where, ServerSettings().vault_key_file),
        cors_origins=_origins(server, where),
        max_active_brackets=_int(server, "max_active_brackets", where, MAX_ACTIVE),
        attestation_key_file=(
            _path(server, "attestation_key_file", where, Path())
            if "attestation_key_file" in server
            else None
        ),
    )
    if not 0 <= settings.port <= 65_535:
        raise ConfigError("server.port must be between 0 and 65535")
    if settings.max_active_brackets < 1:
        raise ConfigError("server.max_active_brackets must be at least 1")
    if settings.token is None and not _is_loopback(settings.host):
        raise ConfigError(
            f"server.host {settings.host} is reachable from other machines: set server.token_env"
            " or server.token_file so clients must present a bearer token"
        )
    return settings


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


# -- building venues -------------------------------------------------------------------------------


@dataclass
class _Context:
    clock: Callable[[], int]
    environ: Mapping[str, str]
    vault: Callable[[], KeyVault]
    home: Path
    """The directory of the database, where a venue may keep state of its own."""


def _paper(name: str, raw: Mapping[str, Any], ctx: _Context) -> Venue:
    where = f"venues.{name}"
    instruments_raw = _table(raw, "instruments", where)
    if not instruments_raw and not _bool(raw, "live", where, False):
        raise ConfigError(f"{where}.instruments must list at least one symbol")
    instruments: dict[str, InstrumentSpec] = {}
    for symbol, spec in instruments_raw.items():
        if not isinstance(spec, dict):
            raise ConfigError(f"{where}.instruments.{symbol} must be a table")
        try:
            instruments[symbol] = InstrumentSpec(
                symbol=symbol,
                tick_size=_float(spec, "tick_size", f"{where}.instruments.{symbol}", 0.0),
                lot_size=_float(spec, "lot_size", f"{where}.instruments.{symbol}", 0.0),
                min_qty=_float(spec, "min_qty", f"{where}.instruments.{symbol}", 0.0),
            )
        except ValueError as error:
            raise ConfigError(f"{where}.instruments.{symbol}: {error}") from None
    defaults = PaperConfig()
    asset_class = _str(raw, "asset_class", where, defaults.asset_class)
    if asset_class not in ("CRYPTO", "EQUITY", "FX", "FUTURES", "OPTIONS"):
        raise ConfigError(f"{where}.asset_class must be CRYPTO, EQUITY, FX, FUTURES or OPTIONS")
    config = PaperConfig(
        maker_fee=_float(raw, "maker_fee", where, defaults.maker_fee),
        taker_fee=_float(raw, "taker_fee", where, defaults.taker_fee),
        latency_ms=_int(raw, "latency_ms", where, defaults.latency_ms),
        depth_overflow_bps=_float(raw, "depth_overflow_bps", where, defaults.depth_overflow_bps),
        no_book_slippage_bps=_float(
            raw, "no_book_slippage_bps", where, defaults.no_book_slippage_bps
        ),
        leverage=_float(raw, "leverage", where, defaults.leverage),
        spot=_bool(raw, "spot", where, defaults.spot),
        asset_class=asset_class,  # type: ignore[arg-type]
    )
    state = ctx.home / f"{name}.state.json"
    if "state" in raw:
        state = Path(_str(raw, "state", where)).expanduser()
    return PaperVenue(instruments, name=name, config=config, clock=ctx.clock, state_path=state)


def paper_prices_of(raw: Mapping[str, Any]) -> tuple[list[str], PriceSettings]:
    """The paper venues that fill at live prices (``live = true``) and where from."""
    names: list[str] = []
    settings = defaults = PriceSettings()
    for name, table in _table(raw, "venues", "").items():
        where = f"venues.{name}"
        if not isinstance(table, dict) or table.get("kind") != "paper":
            continue
        if not _bool(table, "live", where, False):
            continue
        own = PriceSettings(
            binance_ws=_live_url(table, "binance_ws", where, defaults.binance_ws, "wss"),
            binance_rest=_live_url(table, "binance_rest", where, defaults.binance_rest, "https"),
            hyperliquid_ws=_live_url(
                table, "hyperliquid_ws", where, defaults.hyperliquid_ws, "wss"
            ),
            hyperliquid_info=_live_url(
                table, "hyperliquid_info", where, defaults.hyperliquid_info, "https"
            ),
        )
        if names and own != settings:
            raise ConfigError(f"{where}: paper venues share one price feed, so its URLs too")
        settings = own
        names.append(name)
    return names, settings


def with_live_paper(raw: Mapping[str, Any]) -> dict[str, Any]:
    """``raw`` with live prices for every paper venue that does not say otherwise."""
    venues = {
        name: {"live": True, **table}
        if isinstance(table, dict) and table.get("kind") == "paper"
        else table
        for name, table in _table(raw, "venues", "").items()
    }
    return {**raw, "venues": venues}


def _hyperliquid(name: str, raw: Mapping[str, Any], ctx: _Context) -> Venue:
    from .venues.hyperliquid import VENUE, HyperliquidVenue

    where = f"venues.{name}"
    if name != VENUE:
        raise ConfigError(f"{where}: the Hyperliquid venue must be named {VENUE!r}")
    network = _network(raw, where)
    return HyperliquidVenue(
        ctx.vault(),
        clock=ctx.clock,
        network=network,
        slippage=_float(raw, "slippage", where, 0.05),
    )


def _network(raw: Mapping[str, Any], where: str) -> str:
    network = _str(raw, "network", where, "testnet")
    if network not in ("mainnet", "testnet"):
        raise ConfigError(f"{where}.network must be mainnet or testnet")
    return network


def _ccxt(name: str, raw: Mapping[str, Any], ctx: _Context) -> Venue:
    import ccxt.pro as ccxtpro

    from .venues.ccxt_venue import CcxtVenue

    where = f"venues.{name}"
    exchange_id = _str(raw, "exchange", where)
    exchange_class = getattr(ccxtpro, exchange_id, None)
    if exchange_class is None or exchange_id not in ccxtpro.exchanges:
        raise ConfigError(f"{where}.exchange: CCXT Pro has no exchange {exchange_id!r}")
    market_type = _str(raw, "market_type", where, "swap")
    if market_type not in ("spot", "swap"):
        raise ConfigError(f"{where}.market_type must be spot or swap")
    options: dict[str, Any] = {
        "enableRateLimit": True,
        "options": {"defaultType": market_type},
    }
    for key, ccxt_key in (("api_key", "apiKey"), ("secret", "secret"), ("password", "password")):
        value = read_secret(raw, key, where, environ=ctx.environ, required=key != "password")
        if value is not None:
            options[ccxt_key] = value.reveal()
    exchange = exchange_class(options)
    if _bool(raw, "sandbox", where, False):
        exchange.set_sandbox_mode(True)
    asset_class = _str(raw, "asset_class", where, "CRYPTO")
    return CcxtVenue(
        exchange,
        name=name,
        account_id=_str(raw, "account_id", where),
        market_type=market_type,  # type: ignore[arg-type]
        clock=ctx.clock,
        asset_class=asset_class,  # type: ignore[arg-type]
        amend_stops=_bool(raw, "amend_stops", where, False),
    )


def _ibkr(name: str, raw: Mapping[str, Any], ctx: _Context) -> Venue:
    from ib_async import IB, Contract

    from .venues.ibkr import IbkrVenue

    where = f"venues.{name}"
    contracts_raw = _table(raw, "contracts", where)
    if not contracts_raw:
        raise ConfigError(f"{where}.contracts must map at least one symbol to a contract")
    contracts: dict[str, Contract] = {}
    for symbol, fields in contracts_raw.items():
        if not isinstance(fields, dict):
            raise ConfigError(f"{where}.contracts.{symbol} must be a table of contract fields")
        try:
            contracts[symbol] = Contract.create(**fields)
        except TypeError as error:
            raise ConfigError(f"{where}.contracts.{symbol}: {error}") from None
    host = _str(raw, "host", where, "127.0.0.1")
    port = _int(raw, "port", where, 7497)
    client_id = _int(raw, "client_id", where)
    account_id = _str(raw, "account_id", where)
    ib = IB()

    async def connect() -> Any:
        return await ib.connectAsync(host, port, clientId=client_id, account=account_id)

    return IbkrVenue(
        ib,
        account_id=account_id,
        contracts=contracts,
        clock=ctx.clock,
        name=name,
        connect=connect,
        reserves_balance=_bool(raw, "reserves_balance", where, False),
        outside_rth=_bool(raw, "outside_rth", where, False),
    )


def _tradovate(name: str, raw: Mapping[str, Any], ctx: _Context) -> Venue:
    from .venues.tradovate import TradovateCredentials, TradovateVenue

    where = f"venues.{name}"

    def secret(key: str) -> Secret:
        value = read_secret(raw, key, where, environ=ctx.environ)
        assert value is not None
        return value

    environment = _str(raw, "environment", where, "demo")
    if environment not in ("demo", "live"):
        raise ConfigError(f"{where}.environment must be demo or live")
    credentials = TradovateCredentials(
        name=secret("name").reveal(),
        password=secret("password"),
        app_id=_str(raw, "app_id", where),
        app_version=_str(raw, "app_version", where),
        cid=secret("cid").reveal(),
        sec=secret("sec"),
        device_id=_str(raw, "device_id", where),
    )
    return TradovateVenue(
        credentials,
        account=_str(raw, "account", where),
        clock=ctx.clock,
        environment=environment,  # type: ignore[arg-type]
        name=name,
        fee_per_contract=_float(raw, "fee_per_contract", where, 0.0),
    )


def _remote(name: str, raw: Mapping[str, Any], ctx: _Context) -> Venue:
    from .venues.remote import DYDX_CAPABILITIES, RemoteVenue

    where = f"venues.{name}"
    url = _live_url(raw, "url", where, "ws://127.0.0.1:8765", "wss")
    token = read_secret(raw, "token", where, environ=ctx.environ)
    assert token is not None
    capabilities = DYDX_CAPABILITIES
    if "capabilities" in raw:
        try:
            capabilities = VenueCapabilities.model_validate(_table(raw, "capabilities", where))
        except ValueError as error:
            raise ConfigError(f"{where}.capabilities: {error}") from None
    return RemoteVenue(url, token, name=name, capabilities=capabilities)


BUILDERS: dict[str, Callable[[str, Mapping[str, Any], _Context], Venue]] = {
    "paper": _paper,
    "hyperliquid": _hyperliquid,
    "ccxt": _ccxt,
    "ibkr": _ibkr,
    "tradovate": _tradovate,
    "remote": _remote,
}


def _enabled(table: Mapping[str, Any], where: str) -> bool:
    return _bool(table, "enabled", where, True)


def _known(table: Mapping[str, Any], where: str, keys: set[str]) -> None:
    unknown = sorted(set(table) - keys - {"enabled"})
    if unknown:
        raise ConfigError(f"{where}: unknown keys {', '.join(unknown)}")


def _optional_path(table: Mapping[str, Any], key: str, where: str) -> Path | None:
    return _path(table, key, where, Path()) if key in table else None


def ledger_of(raw: Mapping[str, Any]) -> LedgerSettings | None:
    table = _table(raw, "social", "")
    where = "social"
    _known(
        table,
        where,
        {"max_fill_age_s", "lake", "market_timeframe", "market_bars", "screen", "reputation"},
    )
    if not _enabled(table, where):
        return None
    return LedgerSettings(
        max_fill_age_s=_float(table, "max_fill_age_s", where, 60.0),
        screen=_table(table, "screen", where) or None,
        reputation=_table(table, "reputation", where) or None,
        lake=_optional_path(table, "lake", where),
        market_timeframe=_str(table, "market_timeframe", where, "1h"),
        market_bars=_int(table, "market_bars", where, 48),
    )


def marketplace_of(raw: Mapping[str, Any]) -> MarketplaceSettings | None:
    table = _table(raw, "marketplace", "")
    where = "marketplace"
    defaults = MarketplaceSettings()
    _known(
        table,
        where,
        {
            "lake",
            "audit_symbol",
            "audit_venue",
            "audit_timeframe",
            "min_audit_bars",
            "min_paper_trades",
            "min_paper_days",
            "max_paper_drawdown",
            "dispute_window_days",
            "max_run_bars",
            "max_audit_bars",
            "max_fuel",
            "max_listings",
        },
    )
    if not _enabled(table, where):
        return None
    settings = MarketplaceSettings(
        lake=_optional_path(table, "lake", where),
        audit_symbol=_str(table, "audit_symbol", where) if "audit_symbol" in table else None,
        audit_venue=_str(table, "audit_venue", where) if "audit_venue" in table else None,
        audit_timeframe=_str(table, "audit_timeframe", where, defaults.audit_timeframe),
        min_audit_bars=_int(table, "min_audit_bars", where, defaults.min_audit_bars),
        min_paper_trades=_int(table, "min_paper_trades", where, defaults.min_paper_trades),
        min_paper_days=_float(table, "min_paper_days", where, defaults.min_paper_days),
        max_paper_drawdown=_float(table, "max_paper_drawdown", where, defaults.max_paper_drawdown),
        dispute_window_days=_float(
            table, "dispute_window_days", where, defaults.dispute_window_days
        ),
        max_run_bars=_int(table, "max_run_bars", where, defaults.max_run_bars),
        max_audit_bars=_int(table, "max_audit_bars", where, defaults.max_audit_bars),
        max_fuel=_int(table, "max_fuel", where, defaults.max_fuel),
        max_listings=_int(table, "max_listings", where, defaults.max_listings),
    )
    if settings.min_audit_bars < 50 or settings.max_run_bars < 1:
        raise ConfigError(f"{where}: min_audit_bars must be >= 50 and max_run_bars >= 1")
    if settings.max_audit_bars < settings.min_audit_bars:
        raise ConfigError(f"{where}.max_audit_bars must be at least min_audit_bars")
    if settings.max_fuel < 1:
        raise ConfigError(f"{where}.max_fuel must be at least 1")
    if settings.max_listings < 1:
        raise ConfigError(f"{where}.max_listings must be at least 1")
    if not 0 < settings.max_paper_drawdown < 1:
        raise ConfigError(f"{where}.max_paper_drawdown must be between 0 and 1")
    return settings


def track_records_of(raw: Mapping[str, Any]) -> TrackRecordSettings | None:
    table = _table(raw, "track_records", "")
    where = "track_records"
    d = TrackRecordSettings()
    _known(
        table,
        where,
        {
            "hyperliquid_url",
            "binance_url",
            "ibkr_url",
            "timeout_s",
            "flex_attempts",
            "flex_wait_s",
            "challenge_ttl_s",
        },
    )
    if not _enabled(table, where):
        return None
    urls = {}
    for key in ("hyperliquid_url", "binance_url", "ibkr_url"):
        url = _str(table, key, where, getattr(d, key))
        if urllib.parse.urlsplit(url).scheme != "https":
            raise ConfigError(f"{where}.{key} must be an https URL")
        urls[key] = url
    return TrackRecordSettings(
        **urls,
        timeout_s=_float(table, "timeout_s", where, d.timeout_s),
        flex_attempts=_int(table, "flex_attempts", where, d.flex_attempts),
        flex_wait_s=_float(table, "flex_wait_s", where, d.flex_wait_s),
        challenge_ttl_s=_int(table, "challenge_ttl_s", where, d.challenge_ttl_s),
    )


def _phase6(
    raw: Mapping[str, Any],
    settings: ServerSettings,
    engine: Engine,
    clock: Callable[[], int],
    built: Built,
) -> None:
    """Users, rooms and the Phase 6 services of a configuration, added to ``built``."""
    db = settings.database
    identity = Identity(db)
    built.identity = identity
    built.graduation.owner_of = identity.owner_of
    built.closers.append(identity.close)
    collab_table = _table(raw, "collab", "")
    _known(collab_table, "collab", {"workspace_max_age_s"})
    ledger_settings = ledger_of(raw)
    market_settings = marketplace_of(raw)
    copy_table = _table(raw, "copy", "")
    _known(copy_table, "copy", {"mark_every_s"})
    record_settings = track_records_of(raw)
    key_file = settings.attestation_key_file or db.parent / "oms-attest.pem"
    attestor: Attestor | None = None
    if ledger_settings is not None or market_settings is not None or record_settings is not None:
        try:
            attestor = Attestor.from_file(key_file)
        except (OSError, ValueError) as error:
            raise ConfigError(f"attestation key {key_file}: {error}") from None
    if _enabled(collab_table, "collab"):
        collab = Collab(db, identity, clock=clock)
        built.collab = collab
        built.closers.append(collab.close)
        max_age = _float(collab_table, "workspace_max_age_s", "collab", 86_400.0)
        built.extensions.append(
            WorkspaceReconciler(collab, engine, identity, WorkspaceSettings(max_age_s=max_age))
        )
    if ledger_settings is not None and attestor is not None:
        market = (
            lake_market(
                ledger_settings.lake, ledger_settings.market_timeframe, ledger_settings.market_bars
            )
            if ledger_settings.lake is not None
            else None
        )
        ledger = SignalLedger(db, engine, identity, attestor, ledger_settings, market=market)
        built.extensions.append(ledger)
        built.closers.append(ledger.close)
    marketplace: Marketplace | None = None
    if market_settings is not None and attestor is not None:
        marketplace = Marketplace(db, engine, identity, attestor, market_settings)
        built.extensions.append(marketplace)
        built.closers.append(marketplace.close)
        if _enabled(copy_table, "copy"):
            copier = CopyRouter(
                db,
                engine,
                marketplace,
                mark_every_s=_float(copy_table, "mark_every_s", "copy", 1.0) or None,
            )
            built.extensions.append(copier)
            built.closers.append(copier.close)
    if record_settings is not None and attestor is not None:
        records = TrackRecords(
            db, identity, attestor, record_settings, marketplace=marketplace, clock=clock
        )
        built.extensions.append(records)
        built.closers.append(records.close)


def build(
    raw: Mapping[str, Any],
    *,
    environ: Mapping[str, str] = os.environ,
    clock: Callable[[], int] = now_ms,
) -> Built:
    """Venues, vault and engine of a parsed configuration. Nothing connects until the engine
    starts."""
    settings = settings_of(raw, environ)
    venues_raw = _table(raw, "venues", "")
    if not venues_raw:
        raise ConfigError("configure at least one venue under [venues.<name>]")
    vault: list[KeyVault] = []

    def open_vault() -> KeyVault:
        if not vault:
            settings.vault.parent.mkdir(parents=True, exist_ok=True)
            vault.append(KeyVault.open(settings.vault, settings.vault_key_file))
        return vault[0]

    ctx = _Context(clock=clock, environ=environ, vault=open_vault, home=settings.database.parent)
    venues: dict[str, Venue] = {}
    hyperliquid: Any | None = None
    for name, table in venues_raw.items():
        if not isinstance(table, dict):
            raise ConfigError(f"venues.{name} must be a table")
        kind = _str(table, "kind", f"venues.{name}")
        builder = BUILDERS.get(kind)
        if builder is None:
            raise ConfigError(f"venues.{name}.kind must be one of {', '.join(sorted(BUILDERS))}")
        venues[name] = builder(name, table, ctx)
        if kind == "hyperliquid":
            from .venues.hyperliquid import HyperliquidAgents

            hyperliquid = HyperliquidAgents(
                open_vault(), clock=clock, network=_network(table, f"venues.{name}")
            )
    graduation_settings = graduation_of(raw)
    alert_settings = alerts_of(raw, environ)
    live_settings = live_of(raw, alert_settings)
    paper_live, prices = paper_prices_of(raw)
    settings.database.parent.mkdir(parents=True, exist_ok=True)
    graduation = GraduationLock(settings.database, graduation_settings)
    engine = Engine(
        Store(settings.database),
        venues,
        clock=clock,
        graduation=graduation,
        max_active=settings.max_active_brackets,
    )
    alerts: ScreenerAlerts | None = None
    smart: SmartAlerts | None = None
    push: PushNotifier | None = None
    if alert_settings is not None:
        alerts = ScreenerAlerts(settings.database, alert_settings, clock=clock)
        if alert_settings.push is not None:
            push = PushNotifier(settings.database, alert_settings.push, clock=clock)
        smart = SmartAlerts(
            settings.database, alert_settings, engine=engine, push=push, clock=clock
        )
    built = Built(
        settings,
        engine,
        venues,
        vault[0] if vault else None,
        hyperliquid,
        graduation,
        alerts,
        smart,
        push,
    )
    built.closers += [engine.store.close, graduation.close]
    if alerts is not None:
        built.closers.append(alerts.close)
    if smart is not None:
        built.closers.append(smart.close)
    if push is not None:
        built.closers.append(push.close)
    if built.vault is not None:
        built.closers.append(built.vault.close)
    _phase6(raw, settings, engine, clock, built)
    if paper_live:
        built.paper_feed = PaperFeed(
            [v for v in venues.values() if v.name in paper_live and isinstance(v, PaperVenue)],
            lambda: [(b.order.venue, b.order.symbol) for b in engine.active()],
            prices,
            clock=clock,
        )
        built.extensions.append(built.paper_feed)
    if live_settings is not None and alert_settings is not None and alert_settings.lake:
        built.live = LiveFeeder(live_settings, alert_settings.lake, smart, clock=clock)
        built.extensions.append(built.live)
    return built


def describe(built: Built) -> list[str]:
    lines = [
        f"listening on http://{built.settings.host}:{built.settings.port}"
        f" ({'bearer token' if built.settings.token else 'loopback clients only'})",
        f"state: {built.settings.database}",
    ]
    for name, venue in built.venues.items():
        caps = venue.capabilities
        features = [
            flag
            for flag, on in (
                ("native stops", caps.native_stop),
                ("amend", caps.amend),
                ("reduce-only", caps.reduce_only),
                ("server-side stops", caps.reserves_balance),
            )
            if on
        ]
        if built.paper_feed is not None and name in built.paper_feed.status()["venues"]:
            features.append("live prices")
        lines.append(f"venue {name}: {type(venue).__name__} ({', '.join(features) or 'basic'})")
    from quantterminal import quant

    g = built.graduation.settings
    gates = quant.validation_config(g.validation)
    lines.append(
        "graduation lock: live brackets with a strategy_hash need a passing validation"
        f" (WFE > {gates['wfa']['min_efficiency']}, PBO < {gates['pbo']['max_pbo']},"
        f" deflated Sharpe > {gates['dsr']['min_deflated_sharpe']}"
        f" with p < {gates['dsr']['max_p_value']}, cost stress, sensitivity drop"
        f" <= {gates['sensitivity']['max_drop']}, Monte Carlo"
        f" {gates['monte_carlo']['paths']} paths); bars from"
        f" {g.lake or 'requests only'}{'' if g.allow_inline_bars or g.lake is None else ' only'}"
    )
    if built.alerts is None:
        lines.append("screener alerts: off (no [alerts] lake)")
    else:
        a = built.alerts.settings
        lines.append(
            f"screener alerts: {len(built.alerts.alerts())} on {a.lake}, every"
            f" {a.default_interval_s:g} s by default (min {a.min_interval_s:g} s), webhook"
            f" {'signed' if a.webhook_secret else 'unsigned' if a.webhook_url else 'off'}"
        )
    services = [type(e).__name__ for e in built.extensions]
    lines.append(
        f"users: {'on' if built.identity is not None else 'off'}; chart rooms and workspaces:"
        f" {'on' if built.collab is not None else 'off'}; services: {', '.join(services) or 'none'}"
    )
    if built.live is None:
        lines.append("live bars: off (no [live])")
    else:
        live = built.live
        fixed = len(live.settings.markets)
        follow = " + smart alert series" if live.settings.follow_alerts else ""
        lines.append(
            f"live bars: {fixed} market{'s' if fixed != 1 else ''}{follow} from Binance and"
            f" Hyperliquid into {live.lake} ({len(live.markets())} streamed now)"
        )
    if built.smart_alerts is not None:
        a = built.smart_alerts.settings
        armed = sum(
            1 for s in built.smart_alerts.alerts() if s.action is not None and s.action.armed
        )
        lines.append(
            f"smart alerts: {len(built.smart_alerts.alerts())} ({armed} armed), brackets to"
            f" {'any venue' if a.live_actions else 'simulated venues only'}, Web Push"
            f" {'on' if built.push is not None else 'off'}"
        )
    return lines


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="quantterminal-oms", description="QuantTerminal Pro execution OMS"
    )
    parser.add_argument("--config", default=os.environ.get("QT_OMS_CONFIG", DEFAULT_CONFIG))
    parser.add_argument("--host", help="overrides server.host")
    parser.add_argument("--port", type=int, help="overrides server.port")
    parser.add_argument(
        "--check", action="store_true", help="validate the configuration and list the venues"
    )
    parser.add_argument(
        "--paper-live",
        action="store_true",
        help="paper venues fill at live Binance and Hyperliquid prices unless their table"
        " says live = false",
    )
    parser.add_argument("--log-level", default="info")
    parser.add_argument(
        "--vapid-keygen",
        metavar="PATH",
        help="write a new Web Push (VAPID) key to PATH (mode 600) and print its public key",
    )
    args = parser.parse_args(argv)
    if args.vapid_keygen is not None:
        try:
            public = generate_vapid_key(args.vapid_keygen)
        except FileExistsError:
            print(
                f"quantterminal-oms: {args.vapid_keygen} exists; not overwritten", file=sys.stderr
            )
            return 2
        print(public)
        return 0

    logging.basicConfig(
        level=args.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s"
    )
    install_redaction(logging.getLogger())
    try:
        raw = load(args.config)
        if args.host is not None or args.port is not None:
            server = dict(_table(raw, "server", ""))
            if args.host is not None:
                server["host"] = args.host
            if args.port is not None:
                server["port"] = args.port
            raw = {**raw, "server": server}
        if args.paper_live:
            raw = with_live_paper(raw)
        built = build(raw)
    except ConfigError as error:
        print(f"quantterminal-oms: {error}", file=sys.stderr)
        return 2
    for line in describe(built):
        print(line, file=sys.stderr)
    if args.check:
        built.close()
        return 0

    import uvicorn

    from .api import create_app

    app = create_app(
        built.engine,
        token=None if built.settings.token is None else built.settings.token.reveal(),
        vault=built.vault,
        hyperliquid=built.hyperliquid,
        cors_origins=built.settings.cors_origins,
        alerts=built.alerts,
        smart_alerts=built.smart_alerts,
        push=built.push,
        identity=built.identity,
        collab=built.collab,
        extensions=built.extensions,
    )
    uvicorn.run(
        app,
        host=built.settings.host,
        port=built.settings.port,
        log_level=args.log_level.lower(),
        # uvicorn's own handlers would print addresses past the redaction of the root logger.
        log_config=None,
        access_log=False,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
