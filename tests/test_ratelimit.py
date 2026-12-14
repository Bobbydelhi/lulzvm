"""Tests for the auth failed-attempt rate limiter (backend/app/ratelimit.py)."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from app.ratelimit import SlidingWindowRateLimiter  # noqa: E402


class FakeClock:
    """Monotonic-looking clock we can advance by hand, for deterministic windows."""

    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def test_limiter_blocks_after_max_attempts_and_reports_retry_after():
    clock = FakeClock()
    limiter = SlidingWindowRateLimiter(max_attempts=10, window_seconds=60, clock=clock)

    for _ in range(10):
        assert limiter.retry_after("1.2.3.4") is None
        limiter.record_failure("1.2.3.4")

    retry_after = limiter.retry_after("1.2.3.4")
    assert retry_after is not None
    assert retry_after > 0


def test_limiter_is_keyed_per_identity():
    clock = FakeClock()
    limiter = SlidingWindowRateLimiter(max_attempts=3, window_seconds=60, clock=clock)

    for _ in range(3):
        limiter.record_failure("ip-a")
    assert limiter.retry_after("ip-a") is not None
    # A different key has its own independent budget.
    assert limiter.retry_after("ip-b") is None


def test_limiter_releases_once_window_expires():
    clock = FakeClock()
    limiter = SlidingWindowRateLimiter(max_attempts=5, window_seconds=60, clock=clock)

    for _ in range(5):
        limiter.record_failure("1.2.3.4")
    assert limiter.retry_after("1.2.3.4") is not None

    clock.advance(61)
    assert limiter.retry_after("1.2.3.4") is None


def test_rate_limit_trips_on_http_api_after_repeated_failed_keys(make_app):
    """End-to-end: repeated bad X-API-Key values from the same client get 429'd."""
    from fastapi.testclient import TestClient

    app = make_app(api_key="s3cret")
    with TestClient(app) as c:
        last = None
        for _ in range(10):
            last = c.get("/api/vms", headers={"X-API-Key": "wrong"})
            assert last.status_code == 401

        blocked = c.get("/api/vms", headers={"X-API-Key": "wrong"})
        assert blocked.status_code == 429
        assert "Retry-After" in blocked.headers
        assert int(blocked.headers["Retry-After"]) > 0

        # Even the correct key is rejected while the window is still open.
        still_blocked = c.get("/api/vms", headers={"X-API-Key": "s3cret"})
        assert still_blocked.status_code == 429


def test_rate_limit_releases_after_window_so_valid_key_works_again(make_app):
    """Advance the limiter's injected clock past the window and confirm recovery."""
    from fastapi.testclient import TestClient

    from app.ratelimit import get_auth_rate_limiter

    app = make_app(api_key="s3cret")
    with TestClient(app) as c:
        limiter = get_auth_rate_limiter(app)
        fake_clock = FakeClock(limiter._clock())
        limiter._clock = fake_clock

        for _ in range(10):
            assert c.get("/api/vms", headers={"X-API-Key": "wrong"}).status_code == 401
        assert c.get("/api/vms", headers={"X-API-Key": "wrong"}).status_code == 429

        fake_clock.advance(61)

        r = c.get("/api/vms", headers={"X-API-Key": "s3cret"})
        assert r.status_code == 200
