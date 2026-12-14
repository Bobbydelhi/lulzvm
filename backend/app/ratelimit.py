"""In-memory sliding-window rate limiter for failed authentication attempts.

Deliberately dependency-free: a dict of per-key deques of failure timestamps,
pruned lazily on access. The clock is injectable so tests can simulate the
window expiring without sleeping or patching global time.
"""

from __future__ import annotations

import time
from collections import defaultdict, deque
from collections.abc import Callable

DEFAULT_MAX_ATTEMPTS = 10
DEFAULT_WINDOW_SECONDS = 60.0


class SlidingWindowRateLimiter:
    """Tracks failed attempts per key and reports whether a key is blocked.

    `max_attempts` failures from the same key within `window_seconds` of each
    other trip the limiter; it releases automatically once the oldest failure
    in the window ages out, with no background cleanup needed.
    """

    def __init__(
        self,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
        window_seconds: float = DEFAULT_WINDOW_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self._clock = clock
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def _prune(self, key: str) -> deque[float]:
        hits = self._hits[key]
        cutoff = self._clock() - self.window_seconds
        while hits and hits[0] < cutoff:
            hits.popleft()
        if not hits:
            self._hits.pop(key, None)
        return hits

    def retry_after(self, key: str) -> int | None:
        """Seconds the caller should wait before retrying, or None if not blocked."""
        hits = self._prune(key)
        if len(hits) < self.max_attempts:
            return None
        remaining = hits[0] + self.window_seconds - self._clock()
        return max(1, int(remaining) + 1)

    def record_failure(self, key: str) -> None:
        self._prune(key)
        self._hits[key].append(self._clock())

    def reset(self) -> None:
        """Test helper: clear all tracked state."""
        self._hits.clear()


def get_auth_rate_limiter(app) -> SlidingWindowRateLimiter:
    """Return the per-app limiter for failed auth attempts, creating it on first use.

    Scoping the limiter to `app.state` (rather than a module-level global) keeps
    it isolated between independently-created app instances, e.g. one per test.
    """
    limiter = getattr(app.state, "auth_rate_limiter", None)
    if limiter is None:
        limiter = SlidingWindowRateLimiter()
        app.state.auth_rate_limiter = limiter
    return limiter
