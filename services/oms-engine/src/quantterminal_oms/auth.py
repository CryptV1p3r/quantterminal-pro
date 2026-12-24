"""Request authentication shared by every router: the caller as a :class:`Principal`.

The application stores its resolver in ``app.state.resolve`` (see :func:`resolver`); route
functions take ``who: Caller`` for the caller and ``dependencies=AdminOnly`` for routes that
configure the server itself. A server without a token also runs behind :class:`LocalOnly`.
"""

from __future__ import annotations

import hmac
import ipaddress
from collections.abc import Callable, Sequence
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request, WebSocket, status
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Receive, Scope, Send
from starlette.websockets import WebSocketClose

from .identity import ADMIN, Identity, Principal

Resolve = Callable[[str | None, str | None], Principal | None]


def loopback(host: str | None) -> bool:
    if host is None:
        return False
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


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
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "missing or invalid bearer token")
    return who


async def admin(who: Annotated[Principal, Depends(caller)]) -> Principal:
    if not who.admin:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "this route is the administrator's")
    return who


Caller = Annotated[Principal, Depends(caller)]
AdminOnly = [Depends(admin)]


def socket_principal(socket: WebSocket) -> Principal | None:
    """The caller of a WebSocket: browsers cannot set headers there, so the token may also
    come as ``?token=``."""
    header = socket.headers.get("authorization")
    query = socket.query_params.get("token")
    if header is None and query is not None:
        header = f"Bearer {query}"
    host = socket.client.host if socket.client else None
    resolve: Resolve = socket.app.state.resolve
    return resolve(header, host)


async def accept(socket: WebSocket) -> Principal | None:
    """Accepts ``socket`` for its caller, or closes it (4401). The caller is looked up again
    after the handshake: a token revoked while it ran opens nothing. The caller of this function
    starts listening for later changes before it awaits anything else."""
    if socket_principal(socket) is None:
        await socket.close(code=4401)
        return None
    await socket.accept()
    who = socket_principal(socket)
    if who is None:
        await socket.close(code=4401)
    return who


def own(who: Principal, account_id: str) -> None:
    """Refuses (403) an account the caller does not own."""
    if not who.owns(account_id):
        raise HTTPException(status.HTTP_403_FORBIDDEN, f"account {account_id} is not yours")
