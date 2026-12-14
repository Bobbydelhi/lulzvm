import json
import logging
import secrets

from fastapi import HTTPException, Request, WebSocket
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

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
    if key and not _valid(_token(request.headers), key):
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


class SecurityHeaders:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope["path"]

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = message.setdefault("headers", [])
                headers += [(b"x-content-type-options", b"nosniff"), (b"x-frame-options", b"DENY")]
                if path not in ("/docs", "/redoc"):
                    headers.append((b"content-security-policy", CSP.encode()))
                if path.startswith("/api/"):
                    headers.append((b"cache-control", b"no-store"))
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
