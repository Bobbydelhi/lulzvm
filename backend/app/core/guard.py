"""Security guards, path containment, auth dependencies, and ASGI middlewares."""

import secrets
import threading
import time
from collections import deque
from collections.abc import Mapping
from pathlib import Path

from fastapi import HTTPException, Request, WebSocket, status
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import get_settings

_MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_TOKEN_SUBPROTOCOL_PREFIXES = (
    "lulzvm-token.",
    "lulzvm-auth.",
    "lulzvm-bearer.",
    "bearer.",
    "api-key.",
    "apikey.",
    "token.",
)
_ISO9660_MAGIC = b"CD001"
_UDF_MAGIC = b"BEA01"
_ISO_PVD_MAGIC_OFFSET = 32769
_ISO_MIN_HEADER_BYTES = _ISO_PVD_MAGIC_OFFSET + len(_ISO9660_MAGIC)

_CSP_POLICY = (
    "default-src 'self'; "
    "script-src 'self' https://cdn.jsdelivr.net/npm/@novnc/novnc@1.5.0/; "
    "style-src 'self'; "
    "img-src 'self' data:; "
    "connect-src 'self' ws: wss:; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'none'"
)


def resolve_safe_path(base_dir: Path, untrusted_name: str) -> Path:
    """Resolve an untrusted relative path strictly inside base_dir."""
    if not untrusted_name or not isinstance(untrusted_name, str):
        raise ValueError("Path name must be a non-empty string.")
    if "\x00" in untrusted_name:
        raise ValueError("Null byte detected in path.")
    if "\\" in untrusted_name:
        raise ValueError("Backslash path separator is not allowed.")

    candidate = Path(untrusted_name)
    if candidate.is_absolute():
        raise ValueError(f"Absolute path is not allowed: {untrusted_name}")
    if untrusted_name in {".", ".."} or ".." in candidate.parts:
        raise ValueError(f"Path traversal detected: {untrusted_name}")

    resolved_base = Path(base_dir).resolve()
    resolved_target = (resolved_base / candidate).resolve()
    if resolved_target == resolved_base or not resolved_target.is_relative_to(resolved_base):
        raise ValueError(f"Resolved path escapes base directory: {untrusted_name}")
    return resolved_target


def _extract_header_token(headers: Mapping[str, str]) -> str:
    api_key = headers.get("x-api-key", "").strip()
    if api_key:
        return api_key
    auth_header = headers.get("authorization", "").strip()
    if auth_header.lower().startswith("bearer "):
        return auth_header[7:].strip()
    return ""


def _is_credential_subprotocol(protocol: str, configured_key: str) -> bool:
    lower = protocol.lower()
    if lower.startswith(_TOKEN_SUBPROTOCOL_PREFIXES):
        return True
    return bool(configured_key and secrets.compare_digest(protocol, configured_key))


def _extract_subprotocol_tokens(raw_protocols: str) -> list[str]:
    tokens: list[str] = []
    for raw_proto in raw_protocols.split(","):
        proto = raw_proto.strip()
        if not proto:
            continue
        lower = proto.lower()
        matched_prefix = False
        for prefix in _TOKEN_SUBPROTOCOL_PREFIXES:
            if lower.startswith(prefix):
                candidate = proto[len(prefix) :].strip()
                if candidate:
                    tokens.append(candidate)
                matched_prefix = True
                break
        if not matched_prefix and proto not in {"binary", "base64"}:
            tokens.append(proto)
    return tokens


def check_request_authenticated(request: Request) -> bool:
    """Return True if request satisfies configured authentication policy."""
    settings = get_settings()
    if not settings.is_auth_enforced:
        return True
    if settings.auth_required and not settings.api_key:
        return False
    provided = _extract_header_token(request.headers)
    if not provided:
        return False
    return secrets.compare_digest(provided, settings.api_key)


def require_api_key(request: Request) -> None:
    """FastAPI dependency enforcing API key authentication and CSRF header checks."""
    settings = get_settings()
    if settings.auth_required and not settings.api_key:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication is required, but LULZVM_API_KEY is not configured.",
        )

    provided = _extract_header_token(request.headers)
    has_explicit_auth = False

    if settings.api_key:
        if not provided or not secrets.compare_digest(provided, settings.api_key):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid or missing API key.",
                headers={"WWW-Authenticate": "Bearer"},
            )
        has_explicit_auth = True

    if request.method.upper() in _MUTATING_METHODS:
        requested_with = request.headers.get("x-requested-with", "").strip()
        if requested_with != "XMLHttpRequest" and not has_explicit_auth:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="CSRF validation failed: missing X-Requested-With header.",
            )


def select_websocket_subprotocol(websocket: WebSocket) -> str | None:
    """Select a safe WebSocket subprotocol without echoing credential subprotocols."""
    settings = get_settings()
    raw = websocket.headers.get("sec-websocket-protocol", "")
    if not raw:
        return None
    protocols = [part.strip() for part in raw.split(",") if part.strip()]
    if not protocols:
        return None
    if "binary" in protocols:
        return "binary"
    for proto in protocols:
        if not _is_credential_subprotocol(proto, settings.api_key):
            return proto
    return None


def verify_websocket_api_key(websocket: WebSocket) -> bool:
    """Verify WebSocket connection credentials via headers or Sec-WebSocket-Protocol."""
    settings = get_settings()
    if not settings.is_auth_enforced:
        return True
    if settings.auth_required and not settings.api_key:
        return False

    header_token = _extract_header_token(websocket.headers)
    if header_token and secrets.compare_digest(header_token, settings.api_key):
        return True

    raw_protocols = websocket.headers.get("sec-websocket-protocol", "")
    if raw_protocols:
        for token in _extract_subprotocol_tokens(raw_protocols):
            if secrets.compare_digest(token, settings.api_key):
                return True

    return False


def validate_iso_magic_bytes(header_bytes: bytes, filename: str) -> None:
    """Validate .iso filename extension and ISO-9660/UDF volume descriptor magic bytes."""
    if not filename or not filename.lower().endswith(".iso"):
        raise ValueError("Only .iso files are allowed.")
    if len(header_bytes) < _ISO_MIN_HEADER_BYTES:
        raise ValueError("File is too small to be a valid ISO-9660 image.")
    magic = header_bytes[_ISO_PVD_MAGIC_OFFSET : _ISO_PVD_MAGIC_OFFSET + len(_ISO9660_MAGIC)]
    if magic not in (_ISO9660_MAGIC, _UDF_MAGIC):
        raise ValueError("Invalid ISO-9660 signature (missing CD001 volume descriptor).")


class SecurityHeadersMiddleware:
    """Pure ASGI middleware appending hardened HTTP security headers."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = str(scope.get("path", ""))
        headers_dict = {
            k.decode("latin1").lower(): v.decode("latin1")
            for k, v in scope.get("headers", [])
        }
        is_https = (
            scope.get("scheme") == "https"
            or headers_dict.get("x-forwarded-proto", "").lower() == "https"
        )

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                raw_headers = list(message.get("headers", []))
                existing = {name.lower() for name, _ in raw_headers}

                def _set_if_absent(name: bytes, value: bytes) -> None:
                    if name.lower() not in existing:
                        raw_headers.append((name, value))
                        existing.add(name.lower())

                _set_if_absent(b"x-content-type-options", b"nosniff")
                _set_if_absent(b"x-frame-options", b"DENY")
                _set_if_absent(b"referrer-policy", b"strict-origin-when-cross-origin")
                _set_if_absent(
                    b"permissions-policy",
                    b"camera=(), microphone=(), geolocation=()",
                )
                _set_if_absent(b"cross-origin-opener-policy", b"same-origin")
                if path not in {"/docs", "/redoc"}:
                    _set_if_absent(
                        b"content-security-policy",
                        _CSP_POLICY.encode("latin1"),
                    )
                if path.startswith("/api/"):
                    _set_if_absent(b"cache-control", b"no-store")
                if is_https:
                    _set_if_absent(
                        b"strict-transport-security",
                        b"max-age=31536000; includeSubDomains",
                    )

                message["headers"] = raw_headers
            await send(message)

        await self.app(scope, receive, send_with_headers)


class RateLimiterMiddleware:
    """In-memory sliding-window per-client HTTP rate limiter (pure ASGI)."""

    def __init__(
        self,
        app: ASGIApp,
        limit_per_minute: int | None = None,
        window_seconds: float = 60.0,
    ) -> None:
        self.app = app
        self._limit_per_minute = limit_per_minute
        self._window_seconds = window_seconds
        self._lock = threading.Lock()
        self._buckets: dict[str, deque[float]] = {}
        self._last_cleanup = time.monotonic()

    def _get_limit(self) -> int:
        if self._limit_per_minute is not None:
            return self._limit_per_minute
        return get_settings().rate_limit_per_minute

    def _check_rate(self, client_key: str, limit: int) -> tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - self._window_seconds

        with self._lock:
            if now - self._last_cleanup > self._window_seconds:
                stale_keys = [
                    key
                    for key, bucket in self._buckets.items()
                    if not bucket or bucket[-1] <= cutoff
                ]
                for key in stale_keys:
                    del self._buckets[key]
                self._last_cleanup = now

            bucket = self._buckets.setdefault(client_key, deque())
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()

            if len(bucket) >= limit:
                retry_after = max(1, int(self._window_seconds - (now - bucket[0])) + 1)
                return False, retry_after

            bucket.append(now)
            return True, 0

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        if str(scope.get("method", "")).upper() == "OPTIONS":
            await self.app(scope, receive, send)
            return

        limit = self._get_limit()
        if limit <= 0:
            await self.app(scope, receive, send)
            return

        client = scope.get("client")
        client_key = client[0] if client else "unknown"
        allowed, retry_after = self._check_rate(client_key, limit)

        if not allowed:
            body = b'{"detail":"Rate limit exceeded. Please try again later."}'
            await send(
                {
                    "type": "http.response.start",
                    "status": 429,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode("latin1")),
                        (b"retry-after", str(retry_after).encode("latin1")),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": body})
            return

        await self.app(scope, receive, send)
