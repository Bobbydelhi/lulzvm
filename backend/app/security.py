import ipaddress
import json
import logging
import secrets

from fastapi import HTTPException, Request, WebSocket
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .ratelimit import get_auth_rate_limiter

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    "connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; "
    "form-action 'self'; frame-ancestors 'none'"
)
log = logging.getLogger("lulzvm")
_MUTATING = {"POST", "PUT", "PATCH", "DELETE"}


def _token(headers) -> str:
    if key := headers.get("x-api-key", "").strip():
        return key
    auth = headers.get("authorization", "").strip()
    return auth[7:].strip() if auth.lower().startswith("bearer ") else ""


def _valid(provided: str, key: str) -> bool:
    return bool(provided) and secrets.compare_digest(provided.encode(), key.encode())


def is_authenticated(request: Request) -> bool:
    key = request.app.state.settings.api_key
    return not key or _valid(_token(request.headers), key)


def require_auth(request: Request) -> None:
    """Router dependency: API key when configured, CSRF header on mutations otherwise."""
    key = request.app.state.settings.api_key
    if key:
        limiter = get_auth_rate_limiter(request.app)
        client_ip = request.client.host if request.client else "unknown"
        retry_after = limiter.retry_after(client_ip)
        if retry_after is not None:
            raise HTTPException(
                429, "Too many failed authentication attempts.", {"Retry-After": str(retry_after)}
            )
        if not _valid(_token(request.headers), key):
            limiter.record_failure(client_ip)
            raise HTTPException(401, "Invalid or missing API key.", {"WWW-Authenticate": "Bearer"})
    if request.method in _MUTATING and not key:
        if request.headers.get("x-requested-with", "").strip() != "XMLHttpRequest":
            raise HTTPException(403, "CSRF validation failed: missing X-Requested-With header.")


def websocket_authorized(ws: WebSocket) -> bool:
    key = ws.app.state.settings.api_key
    if not key:
        return True
    if _valid(_token(ws.headers), key):
        return True
    protocols = [p.strip() for p in ws.headers.get("sec-websocket-protocol", "").split(",")]
    return any(p.startswith("bearer.") and _valid(p[7:], key) for p in protocols)


def _trusted_proxy_ips(raw: str) -> list[ipaddress.IPv4Network | ipaddress.IPv6Network]:
    nets = []
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        try:
            nets.append(ipaddress.ip_network(part, strict=False))
        except ValueError:
            continue
    return nets


def _is_trusted_proxy(client_ip: str | None, trusted_proxies: str) -> bool:
    """Is `client_ip` one of the reverse proxies listed in LULZVM_TRUSTED_PROXIES?"""
    if not client_ip or not trusted_proxies:
        return False
    entries = {p.strip() for p in trusted_proxies.split(",") if p.strip()}
    if client_ip in entries:
        return True
    try:
        addr = ipaddress.ip_address(client_ip)
    except ValueError:
        return False
    return any(addr in net for net in _trusted_proxy_ips(trusted_proxies))


def _wants_hsts(scope: Scope) -> bool:
    """Only tell browsers to force HTTPS when a trusted TLS-terminating proxy says the request was HTTPS.

    In production this app runs behind uvicorn's own ProxyHeadersMiddleware (`forwarded_allow_ips` is
    set from the same LULZVM_TRUSTED_PROXIES value). When that middleware trusts the direct peer, it
    rewrites `scope["scheme"]` to "https" *and* rewrites `scope["client"]` to the real client's address
    (taken from X-Forwarded-For) before this middleware ever runs - so by the time we get here, `client`
    is the end user, not the proxy, and checking it against LULZVM_TRUSTED_PROXIES would never match.
    Trust that upstream decision via `scope["scheme"]` first; the manual header/IP check below only
    matters when nothing already rewrote the scheme (e.g. tests driving this middleware directly).
    """
    if scope.get("scheme") == "https":
        return True
    try:
        settings = scope["app"].state.settings
    except (KeyError, AttributeError):
        return False
    trusted = getattr(settings, "trusted_proxies", "")
    client = scope.get("client")
    if not _is_trusted_proxy(client[0] if client else None, trusted):
        return False
    headers = dict(scope.get("headers") or [])
    proto = headers.get(b"x-forwarded-proto", b"").decode().strip().lower()
    return proto == "https"


class SecurityHeaders:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope["path"]
        hsts = _wants_hsts(scope)

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = message.setdefault("headers", [])
                headers += [(b"x-content-type-options", b"nosniff"), (b"x-frame-options", b"DENY")]
                if path not in ("/docs", "/redoc"):
                    headers.append((b"content-security-policy", CSP.encode()))
                if path.startswith("/api/"):
                    headers.append((b"cache-control", b"no-store"))
                if hsts:
                    headers.append((b"strict-transport-security", b"max-age=31536000; includeSubDomains"))
            await send(message)

        started = False

        async def tracking_send(message: Message) -> None:
            nonlocal started
            started = started or message["type"] == "http.response.start"
            await send_with_headers(message)

        try:
            await self.app(scope, receive, tracking_send)
        except Exception:
            # Answer 500 here: letting it bubble makes uvicorn drop the keep-alive connection.
            log.exception("Unhandled error on %s %s", scope["method"], path)
            if started:
                raise
            body = json.dumps({"detail": "Internal server error"}).encode()
            await tracking_send({"type": "http.response.start", "status": 500, "headers": [
                (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
            await tracking_send({"type": "http.response.body", "body": body})


class BodyLimit:
    """Reject request bodies over `max_bytes` with 413; ISO uploads have their own limit."""

    def __init__(self, app: ASGIApp, max_bytes: int) -> None:
        self.app, self.max_bytes = app, max_bytes

    @staticmethod
    def _is_upload(path: str) -> bool:
        return path.startswith("/api/storage/") and (path.endswith("/upload") or path.endswith("/upload-iso"))

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or self._is_upload(scope["path"].rstrip("/")):
            return await self.app(scope, receive, send)
        declared = dict(scope["headers"]).get(b"content-length", b"")
        if declared.isdigit() and int(declared) > self.max_bytes:
            return await self._reject(scope, receive, send)
        received = 0

        async def counting_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_bytes:
                    raise HTTPException(413, "Request body too large.")
            return message

        await self.app(scope, counting_receive, send)

    async def _reject(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = JSONResponse({"detail": "Request body too large."}, status_code=413)
        await response(scope, receive, send)
