"""``quantterminal-oms-mcp``: the OMS as MCP tools for Claude Code, over its HTTP API.

    QT_OMS_TOKEN_FILE=~/.quantterminal/oms.token quantterminal-oms-mcp --url http://127.0.0.1:8710

Tools read brackets, positions, previews and graduation status, place and manage brackets, and
manage smart alerts (English rules the OMS compiles itself, with optional Alert -> Bracket
actions). The server holds no keys: the OMS signs with its own delegated keys, and this process
only carries the OMS bearer token, read from ``QT_OMS_TOKEN`` or a mode 600 file named by
``QT_OMS_TOKEN_FILE`` (never from the command line, where other users could read it).

**Paper by default.** Unless started with ``--allow-live``, every tool that could send or cancel an
order (placing, cancelling or closing a bracket, arming or running an alert with a bracket action)
refuses venues the OMS does not report as simulated. Live brackets with a ``strategy_hash`` still
pass the OMS's graduation lock; new alert actions are always stored disarmed, and arming is a
separate tool call.
"""

from __future__ import annotations

import argparse
import functools
import os
from collections.abc import Awaitable, Callable
from typing import Any, Final, Literal, ParamSpec, TypeVar
from urllib.parse import quote

import httpx
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations

from quantterminal.mcp_http import http_token, serve, token_from

__all__ = ["build_server", "main", "read_token"]

DEFAULT_URL: Final = "http://127.0.0.1:8710"
_READ: Final = ToolAnnotations(read_only_hint=True, open_world_hint=False)
_WRITE: Final = ToolAnnotations(
    read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=True
)
_DESTRUCTIVE: Final = ToolAnnotations(
    read_only_hint=False, destructive_hint=True, idempotent_hint=True, open_world_hint=True
)

_P = ParamSpec("_P")
_R = TypeVar("_R")

INSTRUCTIONS: Final = """\
QuantTerminal Pro OMS tools: server-side OCO/OTO brackets, positions, previews and smart alerts.

Always preview_order before place_bracket and show the user the bracket (entry, stop, targets,
size) before placing it. Smart alerts take plain English ("BTC reclaims 68k with volume > 2x
20-bar average and funding is positive"); compile_smart_alert shows the rule tree the OMS will
evaluate. An alert's bracket action is stored disarmed; arm it only when the user asks. Venues
that are not simulated are refused unless this server was started with --allow-live.
"""


def read_token(environ: dict[str, str] | None = None) -> str | None:
    """The OMS bearer token from ``QT_OMS_TOKEN`` or the file named by ``QT_OMS_TOKEN_FILE``
    (refused when its group or others can read it)."""
    return token_from(os.environ if environ is None else environ, "QT_OMS_TOKEN")


def _detail(response: httpx.Response) -> str:
    try:
        body = response.json()
    except ValueError:
        return response.text[:500] or response.reason_phrase
    detail = body.get("detail", body) if isinstance(body, dict) else body
    if isinstance(detail, dict) and "message" in detail:
        return f"{detail['message']} (at {detail.get('start')}..{detail.get('end')})"
    return str(detail)[:1_000]


def _segment(value: str) -> str:
    """An id as one segment of an address, so that it can name nothing but that id."""
    if value in ("", ".", "..") or "/" in value:
        raise ValueError(f"{value!r} is not an id")
    return quote(value, safe="")


def build_server(
    url: str = DEFAULT_URL,
    token: str | None = None,
    *,
    allow_live: bool = False,
    transport: httpx.AsyncBaseTransport | None = None,
) -> MCPServer:
    """The MCP server over the OMS at ``url``."""
    server = MCPServer("quantterminal-oms", instructions=INSTRUCTIONS)
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    loopback = httpx.URL(url).host in ("127.0.0.1", "localhost", "::1")

    def client() -> httpx.AsyncClient:
        # Loopback calls must not go through an HTTP(S)_PROXY from the environment.
        return httpx.AsyncClient(
            base_url=url,
            headers=headers,
            timeout=30.0,
            transport=transport,
            trust_env=not loopback,
        )

    async def call(method: str, path: str, **kwargs: Any) -> Any:
        async with client() as http:
            try:
                response = await http.request(method, path, **kwargs)
            except httpx.HTTPError as error:
                raise ToolError(f"cannot reach the OMS at {url}: {type(error).__name__}") from None
        if response.status_code == 401:
            raise ToolError("the OMS refused the token: set QT_OMS_TOKEN or QT_OMS_TOKEN_FILE")
        if response.status_code >= 400:
            raise ToolError(f"OMS {response.status_code}: {_detail(response)}")
        return None if response.status_code == 204 else response.json()

    def tool(
        annotations: ToolAnnotations,
    ) -> Callable[[Callable[_P, Awaitable[_R]]], Callable[_P, Awaitable[_R]]]:
        def register(fn: Callable[_P, Awaitable[_R]]) -> Callable[_P, Awaitable[_R]]:
            @functools.wraps(fn)
            async def guarded(*args: _P.args, **kwargs: _P.kwargs) -> _R:
                try:
                    return await fn(*args, **kwargs)
                except ValueError as exc:
                    raise ToolError(str(exc)) from exc

            server.add_tool(guarded, annotations=annotations)
            return fn

        return register

    async def simulated() -> set[str]:
        health = await call("GET", "/health")
        return set(health.get("simulated_venues", []))

    async def check_venue(venue: str, doing: str) -> None:
        if allow_live:
            return
        if venue not in await simulated():
            raise ValueError(
                f"{venue} is not a simulated venue: {doing} on it needs this server started"
                " with --allow-live"
            )

    async def end_bracket(order_id: str, how: str, doing: str) -> dict[str, Any]:
        path = f"/v1/brackets/{_segment(order_id)}"
        if not allow_live:
            await check_venue(str((await call("GET", path))["order"]["venue"]), doing)
        ended: dict[str, Any] = await call("POST", f"{path}/{how}")
        return ended

    async def check_alert_action(alert_id: str, doing: str) -> dict[str, Any]:
        alert: dict[str, Any] = await call("GET", f"/v1/smart-alerts/{_segment(alert_id)}")
        action = alert.get("action")
        if action is not None:
            await check_venue(str(action["venue"]), doing)
        return alert

    @tool(_READ)
    async def oms_health() -> dict[str, Any]:
        """The OMS's venues (and which are simulated), active brackets and storage mode."""
        health: dict[str, Any] = await call("GET", "/health")
        health["live_orders_allowed_here"] = allow_live
        return health

    @tool(_READ)
    async def list_brackets(
        account_id: str | None = None, active_only: bool = True, limit: int = 50
    ) -> list[dict[str, Any]]:
        """Brackets with their state, fills, P&L and venue orders (active ones by default)."""
        params: dict[str, Any] = {"active": active_only, "limit": max(1, min(limit, 1_000))}
        if account_id:
            params["account_id"] = account_id
        found: list[dict[str, Any]] = await call("GET", "/v1/brackets", params=params)
        return found

    @tool(_READ)
    async def get_bracket(order_id: str) -> dict[str, Any]:
        """One bracket with its venue orders."""
        found: dict[str, Any] = await call("GET", f"/v1/brackets/{_segment(order_id)}")
        return found

    @tool(_READ)
    async def positions(account_id: str, venue: str | None = None) -> list[dict[str, Any]]:
        """Open positions of an account (canonical PortfolioPosition rows)."""
        params = {"venue": venue} if venue else {}
        found: list[dict[str, Any]] = await call(
            "GET", f"/v1/accounts/{_segment(account_id)}/positions", params=params
        )
        return found

    @tool(_READ)
    async def preview_order(
        venue: str,
        account_id: str,
        symbol: str,
        side: Literal["BUY", "SELL"],
        qty: float,
        limit_price: float | None = None,
    ) -> dict[str, Any]:
        """Expected fill price, slippage, fees and gas of an order before it is placed."""
        body = {
            "venue": venue,
            "account_id": account_id,
            "symbol": symbol,
            "side": side,
            "qty": qty,
            "limit_price": limit_price,
        }
        found: dict[str, Any] = await call("POST", "/v1/preview", json=body)
        return found

    @tool(_WRITE)
    async def place_bracket(
        account_id: str,
        venue: str,
        symbol: str,
        side: Literal["BUY", "SELL"],
        entry_type: Literal["MARKET", "LIMIT", "STOP_LIMIT"],
        entry_price: float,
        qty: float,
        stop_price: float,
        targets: list[dict[str, float]],
        trailing_percent: float | None = None,
        strategy_hash: str | None = None,
        order_id: str | None = None,
    ) -> dict[str, Any]:
        """Places a server-side OCO/OTO bracket: entry, stop and take-profit legs
        (``targets``: ``[{"target_price": 69000, "qty_fraction": 0.5}, ...]``, fractions adding
        up to 1). Simulated venues only unless the server runs with --allow-live."""
        await check_venue(venue, "placing a bracket")
        stop: dict[str, Any] = {"stop_price": stop_price}
        if trailing_percent is not None:
            stop["trailing_config"] = {"trail_type": "PERCENT", "trail_value": trailing_percent}
        body: dict[str, Any] = {
            "account_id": account_id,
            "venue": venue,
            "symbol": symbol,
            "side": side,
            "entry_type": entry_type,
            "entry_price": entry_price,
            "qty": qty,
            "take_profit_legs": targets,
            "stop_loss_leg": stop,
        }
        if strategy_hash:
            body["strategy_hash"] = strategy_hash
        if order_id:
            body["order_id"] = order_id
        placed: dict[str, Any] = await call("POST", "/v1/brackets", json=body)
        return placed

    @tool(_DESTRUCTIVE)
    async def cancel_bracket(order_id: str) -> dict[str, Any]:
        """Cancels a bracket: unfilled orders are cancelled; a filled position stays open.
        Simulated venues only unless the server runs with --allow-live."""
        return await end_bracket(order_id, "cancel", "cancelling a bracket")

    @tool(_DESTRUCTIVE)
    async def flatten_bracket(order_id: str) -> dict[str, Any]:
        """Cancels a bracket's orders and closes its position at market.
        Simulated venues only unless the server runs with --allow-live."""
        return await end_bracket(order_id, "flatten", "closing a bracket")

    @tool(_READ)
    async def graduation_status(strategy_hash: str) -> dict[str, Any]:
        """Whether a strategy may trade live: its latest six-check validation on the OMS."""
        found: dict[str, Any] = await call(
            "GET", f"/v1/strategies/graduations/{_segment(strategy_hash)}"
        )
        return found

    @tool(_READ)
    async def compile_smart_alert(text: str, timeframe: str = "1h") -> dict[str, Any]:
        """The AND/OR/NOT/SEQUENCE tree the OMS compiles from an English alert rule."""
        found: dict[str, Any] = await call(
            "POST", "/v1/smart-alerts/compile", json={"text": text, "timeframe": timeframe}
        )
        return found

    @tool(_WRITE)
    async def create_smart_alert(
        text: str,
        symbol: str | None = None,
        venue: str | None = None,
        timeframe: str | None = None,
        trigger: Literal["edge", "every_bar"] = "edge",
        interval_s: float | None = None,
        cooldown_s: float = 0.0,
        webhook: bool = False,
        push: bool = False,
        bracket: dict[str, Any] | None = None,
        name: str | None = None,
    ) -> dict[str, Any]:
        """Creates a smart alert the OMS evaluates as bars arrive. ``bracket`` (optional) is
        the Alert -> Bracket action: ``account_id``, ``venue``, ``symbol``, ``side``, ``qty``,
        ``entry_type`` (MARKET or LIMIT), ``stop`` (``{"kind": "percent"|"atr", "value": ...}``),
        ``targets`` (``[{"r": 2, "qty_fraction": 1}]``). It is always stored disarmed."""
        body: dict[str, Any] = {
            "text": text,
            "trigger": trigger,
            "cooldown_s": cooldown_s,
            "webhook": webhook,
            "push": push,
        }
        for key, value in (
            ("symbol", symbol),
            ("venue", venue),
            ("timeframe", timeframe),
            ("interval_s", interval_s),
            ("name", name),
        ):
            if value is not None:
                body[key] = value
        if bracket is not None:
            body["action"] = {**bracket, "armed": False}
        created: dict[str, Any] = await call("POST", "/v1/smart-alerts", json=body)
        return created

    @tool(_READ)
    async def list_smart_alerts() -> list[dict[str, Any]]:
        """Every smart alert with its series, last evaluation and bracket action."""
        found: list[dict[str, Any]] = await call("GET", "/v1/smart-alerts")
        return found

    @tool(_READ)
    async def smart_alert_events(alert_id: str | None = None, limit: int = 20) -> list[Any]:
        """The latest fires, errors and recoveries (with any bracket each fire sent)."""
        path = (
            f"/v1/smart-alerts/{_segment(alert_id)}/events"
            if alert_id
            else "/v1/smart-alerts/events"
        )
        found: list[Any] = await call("GET", path, params={"limit": max(1, min(limit, 1_000))})
        return found

    @tool(_WRITE)
    async def run_smart_alert(alert_id: str) -> dict[str, Any]:
        """Evaluates an alert now. If its bracket action is armed and the rule fires on the
        latest bar, the OMS sends the bracket."""
        alert = await check_alert_action(alert_id, "running an alert with an armed bracket")
        del alert
        found: dict[str, Any] = await call("POST", f"/v1/smart-alerts/{_segment(alert_id)}/run")
        return found

    @tool(_WRITE)
    async def arm_smart_alert(alert_id: str, armed: bool = True) -> dict[str, Any]:
        """Arms (or disarms) an alert's bracket action: once armed, a fire sends the bracket."""
        if armed:
            await check_alert_action(alert_id, "arming a bracket")
        found: dict[str, Any] = await call(
            "POST", f"/v1/smart-alerts/{_segment(alert_id)}/arm", json={"armed": armed}
        )
        return found

    @tool(_DESTRUCTIVE)
    async def delete_smart_alert(alert_id: str) -> dict[str, str]:
        """Deletes an alert and its events (brackets it already sent stay in the OMS)."""
        await call("DELETE", f"/v1/smart-alerts/{_segment(alert_id)}")
        return {"deleted": alert_id}

    return server


def main(argv: list[str] | None = None) -> int:
    """``quantterminal-oms-mcp``: serve the OMS tools over stdio, or over streamable HTTP on a
    loopback port with ``--http PORT`` (paper venues only there: ``--allow-live`` needs stdio,
    where only the MCP client that started the server can call it). On a port, callers need the
    token in ``QT_MCP_TOKEN`` or ``QT_MCP_TOKEN_FILE``, which is not the one of the OMS."""
    parser = argparse.ArgumentParser(
        prog="quantterminal-oms-mcp", description="QuantTerminal Pro OMS tools for MCP clients"
    )
    parser.add_argument("--url", default=os.environ.get("QT_OMS_URL", DEFAULT_URL))
    parser.add_argument(
        "--allow-live",
        action="store_true",
        help="let tools place, arm, cancel or close brackets on venues that are not simulated",
    )
    parser.add_argument(
        "--http",
        type=int,
        metavar="PORT",
        help="serve streamable HTTP on 127.0.0.1:PORT/mcp instead of stdio, for callers with"
        " the bearer token of QT_MCP_TOKEN or QT_MCP_TOKEN_FILE",
    )
    args = parser.parse_args(argv)
    if args.http is not None and args.allow_live:
        parser.error("--allow-live is only available over stdio")
    try:
        token = read_token()
        callers = None if args.http is None else http_token()
        if callers is not None and callers == token:
            raise ValueError("the token for --http must not be the OMS token: make one of its own")
    except (OSError, ValueError) as error:
        parser.error(str(error))
    server = build_server(args.url, token, allow_live=args.allow_live)
    if callers is None:
        server.run("stdio")
    else:
        serve(server, args.http, callers)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
