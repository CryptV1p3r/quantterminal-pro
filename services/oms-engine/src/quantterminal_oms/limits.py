"""How often something may happen: a count per key over a sliding window."""

from __future__ import annotations

from collections import deque


class Rate:
    """At most ``most`` events of one key within ``window_ms``."""

    def __init__(self, most: int, window_ms: int) -> None:
        self.most = most
        self.window_ms = window_ms
        self._seen: dict[str, deque[int]] = {}

    def full(self, key: str, now: int) -> bool:
        seen = self._seen.get(key)
        if seen is None:
            return False
        while seen and seen[0] <= now - self.window_ms:
            seen.popleft()
        if not seen:
            del self._seen[key]
        return len(seen) >= self.most

    def add(self, key: str, now: int) -> None:
        self._seen.setdefault(key, deque()).append(now)
