"""Streamable HTTP for the MCP servers (``--http PORT``), for callers with their token only.

A loopback port keeps other computers out, not the other users and programs of this one: whatever
connects would drive the tools as whoever started the server. So a server on a port asks every
request for a bearer token of its own, from ``QT_MCP_TOKEN`` or the file that
``QT_MCP_TOKEN_FILE`` names, and does not start without one. Over stdio only the client that
started the server can talk to it, and no token is needed.
"""

from __future__ import annotations

import hmac
import os
import stat
from collections.abc import Mapping
from pathlib import Path

import uvicorn
from mcp.server.mcpserver import MCPServer
from starlette.responses import PlainTextResponse
from starlette.types import ASGIApp, Receive, Scope, Send

TOKEN_VARIABLE = "QT_MCP_TOKEN"


def token_from(environ: Mapping[str, str], variable: str) -> str | None:
    """The token in ``variable``, or in the file named by ``<variable>_FILE`` (refused when its
    group or others can read it). ``None`` when neither is set."""
    value = environ.get(variable)
    file_name = environ.get(f"{variable}_FILE")
    if value and file_name:
        raise ValueError(f"set {variable} or {variable}_FILE, not both")
    if value:
        return value.strip()
    if not file_name:
        return None
    path = Path(file_name).expanduser()
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        raise ValueError(f"{path} is readable by others (mode {mode:o}): run `chmod 600 {path}`")
    token = path.read_text().strip()
    if not token:
        raise ValueError(f"{path} is empty")
    return token


def http_token(environ: Mapping[str, str] | None = None) -> str:
    """The token of a server on a port; raises ``ValueError`` without one."""
    token = token_from(os.environ if environ is None else environ, TOKEN_VARIABLE)
    if not token:
        raise ValueError(
            f"--http needs a token for its callers: name a file only you can read in"
            f" {TOKEN_VARIABLE}_FILE (or set {TOKEN_VARIABLE})"
        )
    return token


class BearerOnly:
    """Answers 401 to every request without the bearer token."""

    def __init__(self, app: ASGIApp, token: str) -> None:
        self._app = app
        self._token = token.encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan" or (scope["type"] == "http" and self._allowed(scope)):
            await self._app(scope, receive, send)
        elif scope["type"] == "http":
            refused = PlainTextResponse(
                "a bearer token is needed", 401, headers={"WWW-Authenticate": "Bearer"}
            )
            await refused(scope, receive, send)
        else:
            await send({"type": "websocket.close", "code": 1008})

    def _allowed(self, scope: Scope) -> bool:
        given = [value for name, value in scope["headers"] if name == b"authorization"]
        if len(given) != 1:
            return False
        scheme, _, token = given[0].partition(b" ")
        return scheme.lower() == b"bearer" and hmac.compare_digest(token.strip(), self._token)


def serve(server: MCPServer, port: int, token: str) -> None:
    """Serves ``http://127.0.0.1:PORT/mcp`` until interrupted. The MCP SDK refuses foreign
    ``Host`` and ``Origin`` headers on a loopback host (DNS rebinding)."""
    host = "127.0.0.1"
    app = BearerOnly(server.streamable_http_app(host=host), token)
    uvicorn.run(app, host=host, port=port, log_level="info", access_log=False)
