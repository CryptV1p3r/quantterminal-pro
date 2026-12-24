"""Threads for heavy work that users ask for: audits, module runs, the six checks.

They are apart from the event loop's default threads, which the Hyperliquid venue, the live bar
writer and the alert scans use, so an order never waits behind an audit. There are two of them,
and a user has one job at a time: a second one is refused (:class:`BusyError`, HTTP 429) instead
of queued.
"""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor

from .identity import Principal


class BusyError(RuntimeError):
    """The user already has a job running."""


def owner_of(who: Principal) -> str | None:
    """Whose place a job of ``who`` takes; the administrator's jobs only wait for a thread."""
    return None if who.admin else who.user_id


class Workers:
    def __init__(self, threads: int = 2) -> None:
        self._pool = ThreadPoolExecutor(threads, thread_name_prefix="oms-worker")
        self._lock = threading.Lock()
        self._busy: set[str] = set()

    async def run[T](self, owner: str | None, job: Callable[[], T]) -> T:
        """Runs ``job`` on a worker thread. ``owner`` keeps their place until the job itself
        ends, also when the request that asked for it is gone by then."""
        if owner is not None:
            with self._lock:
                if owner in self._busy:
                    raise BusyError("one audit, run or validation at a time: yours is running")
                self._busy.add(owner)
        try:
            future = self._pool.submit(job)
        except RuntimeError:
            self._release(owner)
            raise
        future.add_done_callback(lambda _: self._release(owner))
        return await asyncio.wrap_future(future)

    def _release(self, owner: str | None) -> None:
        if owner is not None:
            with self._lock:
                self._busy.discard(owner)

    def close(self) -> None:
        """Takes no more jobs and drops those that wait for a thread."""
        self._pool.shutdown(wait=False, cancel_futures=True)
