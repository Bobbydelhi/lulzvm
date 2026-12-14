"""Production entry point: `python -m lulzvm`. Configuration comes from LULZVM_* variables."""

import ipaddress
import logging
import sys

from app.config import Settings
from app.logging_setup import configure_logging

log = logging.getLogger("lulzvm")
GRACEFUL_SHUTDOWN_SECONDS = 15


def is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def check_bind_policy(settings: Settings) -> list[str]:
    """Refuse an unauthenticated listener on a non-loopback address; returns warnings to log."""
    if settings.api_key or is_loopback(settings.host):
        return []
    if not settings.allow_no_auth:
        raise SystemExit(
            f"Refusing to listen on {settings.host} without LULZVM_API_KEY: anyone who can reach the port "
            "would control this host. Set LULZVM_API_KEY, bind to 127.0.0.1 behind a reverse proxy, or set "
            "LULZVM_ALLOW_NO_AUTH=1 to accept the risk."
        )
    return [
        f"LULZVM_ALLOW_NO_AUTH=1: listening on {settings.host}:{settings.port} WITHOUT authentication. "
        "Anyone who can reach this port can create, destroy and open consoles of every guest."
    ]


def uvicorn_options(settings: Settings) -> dict:
    """Forwarded headers (X-Forwarded-For/Proto) are honoured only from LULZVM_TRUSTED_PROXIES."""
    trusted = settings.trusted_proxies.strip()
    return {
        "host": settings.host,
        "port": settings.port,
        "log_config": None,
        "log_level": settings.log_level.lower(),
        "proxy_headers": bool(trusted),
        "forwarded_allow_ips": trusted or None,
        "server_header": False,
        "timeout_graceful_shutdown": GRACEFUL_SHUTDOWN_SECONDS,
    }


def main() -> int:
    try:
        settings = Settings()
    except ValueError as exc:
        print(f"Invalid configuration: {exc}", file=sys.stderr)
        return 2
    configure_logging(settings.log_level, settings.log_format)
    try:
        warnings = check_bind_policy(settings)
    except SystemExit as exc:
        log.critical("%s", exc.code)
        return 2
    for message in warnings:
        log.warning("%s", message)

    import uvicorn

    from main import create_app

    uvicorn.run(create_app(settings), **uvicorn_options(settings))
    return 0
