"""The threads for heavy work that users ask for: a few of them, one job per user at a time."""

from __future__ import annotations

import asyncio
import threading

import pytest

from quantterminal_oms.workers import BusyError, Workers

pytestmark = pytest.mark.anyio


async def test_a_user_has_one_job_at_a_time() -> None:
    workers = Workers(threads=2)
    go = threading.Event()
    first = asyncio.create_task(workers.run("carol", lambda: go.wait(10)))
    await asyncio.sleep(0)
    with pytest.raises(BusyError, match="one"):
        await workers.run("carol", lambda: True)
    assert await workers.run("dave", lambda: "done") == "done"
    # The operator's jobs have no owner: they wait for a thread instead of being refused.
    waiting = [asyncio.create_task(workers.run(None, lambda: go.wait(10))) for _ in range(3)]
    await asyncio.sleep(0)
    assert not any(t.done() for t in waiting)
    go.set()
    assert await asyncio.gather(first, *waiting) == [True] * 4
    assert await workers.run("carol", lambda: "again") == "again"
    workers.close()


async def test_a_job_keeps_its_place_until_it_ends() -> None:
    """Also when the request that asked for it is gone, or the job fails."""
    workers = Workers(threads=1)
    started, go = threading.Event(), threading.Event()

    def job() -> None:
        started.set()
        go.wait(10)

    request = asyncio.create_task(workers.run("carol", job))
    assert await asyncio.to_thread(started.wait, 10)
    request.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request
    with pytest.raises(BusyError):
        await workers.run("carol", lambda: True)
    # A job that has not started is dropped with its request, and leaves its place at once.
    queued = asyncio.create_task(workers.run("dave", lambda: True))
    await asyncio.sleep(0)
    queued.cancel()
    with pytest.raises(asyncio.CancelledError):
        await queued
    later = asyncio.create_task(workers.run("dave", lambda: "later"))
    go.set()
    assert await later == "later"
    with pytest.raises(ZeroDivisionError):
        await workers.run("carol", lambda: 1 / 0)
    assert await workers.run("carol", lambda: "free") == "free"
    workers.close()
