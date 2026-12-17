"""Optional services an OMS application can carry: each adds routes and may run in the
background while the server is up (the signal ledger, the marketplace, copy trading, the
offline workspace reconciler)."""

from __future__ import annotations

from typing import Protocol

from fastapi import APIRouter


class Extension(Protocol):
    def routes(self, router: APIRouter) -> None:
        """Adds the extension's routes (they inherit the caller authentication)."""

    async def start(self) -> None: ...

    async def stop(self) -> None: ...
