"""Request authentication shared by every router: the caller as a :class:`Principal`.

The application stores its resolver in ``app.state.resolve`` (see :func:`resolver`); route
functions take ``who: Caller`` for the caller and ``dependencies=AdminOnly`` for routes that
configure the server itself. A server without a token also runs behind :class:`LocalOnly`.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hmac
import ipaddress
import json
from collections.abc import Callable, Sequence
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request, WebSocket, status
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from starlette.websockets import WebSocketClose

from .identity import ADMIN, Identity, Principal

Resolve = Callable[[str | None, str | None], Principal | None]

SOCKET_PROTOCOL = "qt.v1"
"""The WebSocket subprotocol a browser offers beside its token, and the one the server names."""
BEARER_PROTOCOL = "qt.bearer."
"""Prefix of the subprotocol that carries a token, base64url without padding."""
FIRST_MESSAGE_S = 10.0
"""How long a signaling connection without credentials may take to send them."""
UNKNOWN_CALLER = "missing or invalid bearer token"
MAX_BODY_BYTES = 32 << 20
"""The largest request body: room for a marketplace module or 100,000 bars."""


def loopback(host: str | None) -> bool:
    if host is None:
        return False
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


class BodyLimit:
    """Refuses a request body beyond ``MAX_BODY_BYTES`` (413), before it is parsed and whoever
    sends it: reading a very large one would fill the memory and hold up every order."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        detail = f"a request body has at most {MAX_BODY_BYTES} bytes"
        too_large = status.HTTP_413_CONTENT_TOO_LARGE
        stated = Headers(scope=scope).get("content-length", "")
        if stated.isdecimal() and int(stated) > MAX_BODY_BYTES:
            await JSONResponse({"detail": detail}, too_large)(scope, receive, send)
            return
        received = 0

        async def counted() -> Message:
            nonlocal received
            message = await receive()
            received += len(message.get("body", b""))
            if received > MAX_BODY_BYTES:
                raise HTTPException(too_large, detail)
            return message

        await self.app(scope, counted, send)


class KnownCaller:
    """Answers 401 to a request with a body from an unknown caller before the body is read. The
    routes ask for the caller too, but only after the framework has read and parsed the body."""

    def __init__(self, app: ASGIApp, resolve: Resolve) -> None:
        self.app = app
        self.resolve = resolve

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] not in ("GET", "HEAD", "OPTIONS"):
            client = scope.get("client")
            header = Headers(scope=scope).get("authorization")
            if self.resolve(header, client[0] if client else None) is None:
                refusal = JSONResponse({"detail": UNKNOWN_CALLER}, status.HTTP_401_UNAUTHORIZED)
                await refusal(scope, receive, send)
                return
        await self.app(scope, receive, send)


class LocalOnly:
    """What a server without a token asks of every request, because a loopback address alone
    does not tell a local program from a web page open in a local browser: a loopback ``Host``,
    and an ``Origin`` (which browsers send and programs do not) that is listed in
    ``cors_origins`` or is the server's own. Everything else gets 403."""

    def __init__(self, app: ASGIApp, origins: Sequence[str] = ()) -> None:
        self.app = app
        self.origins = frozenset(origins)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in ("http", "websocket") and not self._local(Headers(scope=scope)):
            detail = "without a token this server answers only local programs and listed origins"
            refusal: ASGIApp = (
                JSONResponse({"detail": detail}, status.HTTP_403_FORBIDDEN)
                if scope["type"] == "http"
                else WebSocketClose(4403, detail)
            )
            await refusal(scope, receive, send)
            return
        await self.app(scope, receive, send)

    def _local(self, headers: Headers) -> bool:
        host = headers.get("host", "")
        try:
            name = urlsplit(f"//{host}").hostname
        except ValueError:
            return False
        if not loopback(name):
            return False
        origin = headers.get("origin")
        return origin is None or origin in self.origins or origin == f"http://{host}"


def resolver(token: str | None, identity: Identity | None) -> Resolve:
    """Who a request comes from: the server token is the administrator, a user token its user.
    Without a server token only loopback clients are answered, as the administrator unless
    they present a user token."""

    def resolve(header: str | None, host: str | None) -> Principal | None:
        given: str | None = None
        if header is not None:
            scheme, _, value = header.partition(" ")
            if scheme.lower() == "bearer" and value:
                given = value
        if token is None:
            if not loopback(host):
                return None
            user = identity.resolve(given) if identity is not None and given else None
            return user or ADMIN
        if given is None:
            return None
        if hmac.compare_digest(given.encode(), token.encode()):
            return ADMIN
        return identity.resolve(given) if identity is not None else None

    return resolve


async def caller(request: Request) -> Principal:
    host = request.client.host if request.client else None
    resolve: Resolve = request.app.state.resolve
    who = resolve(request.headers.get("authorization"), host)
    if who is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, UNKNOWN_CALLER)
    return who


async def admin(who: Annotated[Principal, Depends(caller)]) -> Principal:
    if not who.admin:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "this route is the administrator's")
    return who


Caller = Annotated[Principal, Depends(caller)]
AdminOnly = [Depends(admin)]


def _host(socket: WebSocket) -> str | None:
    return socket.client.host if socket.client else None


def _credentials(socket: WebSocket) -> str | None:
    """The ``Authorization`` value a WebSocket request amounts to. Browsers cannot set headers
    there, so the token may come as a subprotocol (:data:`BEARER_PROTOCOL`) instead. Programs may
    also send ``?token=``; the web app does not, because servers and proxies log addresses."""
    header = socket.headers.get("authorization")
    if header is not None:
        return header
    for offered in socket.scope.get("subprotocols") or []:
        if offered.startswith(BEARER_PROTOCOL):
            encoded = offered.removeprefix(BEARER_PROTOCOL)
            try:
                raw = base64.b64decode(encoded + "=" * (-len(encoded) % 4), "-_", validate=True)
                return f"Bearer {raw.decode()}"
            except (binascii.Error, UnicodeDecodeError):
                return "Bearer ?"
    query = socket.query_params.get("token")
    return None if query is None else f"Bearer {query}"


async def _open(socket: WebSocket) -> None:
    offered = socket.scope.get("subprotocols") or []
    await socket.accept(subprotocol=SOCKET_PROTOCOL if SOCKET_PROTOCOL in offered else None)


def socket_principal(socket: WebSocket) -> Principal | None:
    """The caller of a WebSocket."""
    resolve: Resolve = socket.app.state.resolve
    return resolve(_credentials(socket), _host(socket))


async def accept(socket: WebSocket) -> Principal | None:
    """Accepts ``socket`` for its caller, or closes it (4401). The caller is looked up again
    after the handshake: a token revoked while it ran opens nothing. The caller of this function
    starts listening for later changes before it awaits anything else."""
    if socket_principal(socket) is None:
        await socket.close(code=4401)
        return None
    await _open(socket)
    who = socket_principal(socket)
    if who is None:
        await socket.close(code=4401)
    return who


async def accept_with_first_message(socket: WebSocket) -> tuple[Principal, str | None] | None:
    """:func:`accept` for signaling, whose browser client (y-webrtc) opens a bare address: such a
    connection names its caller in its first message, ``{"type": "auth", "token": ...}``, within
    :data:`FIRST_MESSAGE_S`. Returns the caller and a first message that was something else, which
    only a server without a token lets through."""
    if _credentials(socket) is not None:
        who = await accept(socket)
        return None if who is None else (who, None)
    await _open(socket)
    text: str | None = None
    try:
        async with asyncio.timeout(FIRST_MESSAGE_S):
            received = await socket.receive()
        if received["type"] == "websocket.disconnect":
            return None
        text = received.get("text")
    except TimeoutError:
        pass
    header: str | None = None
    try:
        message = json.loads(text or "")
    except (ValueError, RecursionError):
        message = None
    if isinstance(message, dict) and message.get("type") == "auth":
        header, text = f"Bearer {message.get('token')}", None
    resolve: Resolve = socket.app.state.resolve
    who = resolve(header, _host(socket))
    if who is None:
        await socket.close(code=4401)
        return None
    return who, text


def own(who: Principal, account_id: str) -> None:
    """Refuses (403) an account the caller does not own."""
    if not who.owns(account_id):
        raise HTTPException(status.HTTP_403_FORBIDDEN, f"account {account_id} is not yours")
