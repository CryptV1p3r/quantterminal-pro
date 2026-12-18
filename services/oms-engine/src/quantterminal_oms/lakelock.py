"""Turns at a lake file inside the OMS process.

DuckDB refuses to open a file read-only while the same process holds a read-write connection to
it, and the reverse. The OMS reads its lake from several services (screener and smart alerts,
the graduation lock, the ledger's market screen, marketplace audits) and, with ``[live]``, writes
closed live bars into it. Every connection goes through :func:`reading` or :func:`writing`, which
let in any number of readers or one writer at a time; a waiting writer goes before new readers,
so a steady stream of alert scans cannot starve the bar writer.
"""

from __future__ import annotations

import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from quantterminal import DataLake


class TurnLock:
    """Many readers or one writer (writer first when both wait)."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._readers = 0
        self._writer = False
        self._writers_waiting = 0

    @contextmanager
    def read(self) -> Iterator[None]:
        with self._cond:
            while self._writer or self._writers_waiting:
                self._cond.wait()
            self._readers += 1
        try:
            yield
        finally:
            with self._cond:
                self._readers -= 1
                if self._readers == 0:
                    self._cond.notify_all()

    @contextmanager
    def write(self) -> Iterator[None]:
        with self._cond:
            self._writers_waiting += 1
            try:
                while self._writer or self._readers:
                    self._cond.wait()
            finally:
                self._writers_waiting -= 1
            self._writer = True
        try:
            yield
        finally:
            with self._cond:
                self._writer = False
                self._cond.notify_all()


_guard = threading.Lock()
_turns: dict[Path, TurnLock] = {}


def turns(path: str | Path) -> TurnLock:
    """The lock of one lake file (by its resolved path)."""
    key = Path(path).expanduser().resolve()
    with _guard:
        return _turns.setdefault(key, TurnLock())


@contextmanager
def reading(path: str | Path) -> Iterator[DataLake]:
    """The lake opened read-only, in a reader's turn."""
    with turns(path).read(), DataLake(path, read_only=True) as lake:
        yield lake


@contextmanager
def writing(path: str | Path) -> Iterator[DataLake]:
    """The lake opened read-write, in the writer's turn."""
    with turns(path).write(), DataLake(path) as lake:
        yield lake
