"""lulzVM FastAPI application factory and static frontend mount."""

import logging
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

_BACKEND_DIR = str(Path(__file__).resolve().parent)
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app.api import auth, containers, network, nodes, storage, vms
from app.core.config import Settings, get_settings
from app.core.guard import RateLimiterMiddleware, SecurityHeadersMiddleware

logger = logging.getLogger("lulzvm")


def _configure_logging(log_level: str) -> None:
    numeric_level = getattr(logging, log_level.upper(), logging.INFO)
    logging.basicConfig(
        level=numeric_level,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )


def _ensure_runtime_dirs(settings: Settings) -> None:
    runtime_dirs = (
        settings.config_dir,
        settings.config_dir / "vms",
        settings.config_dir / "containers",
        settings.data_dir,
        settings.images_dir,
        settings.run_dir,
        settings.log_dir,
        settings.log_dir / "vms",
        settings.lxc_dir,
    )
    for directory in runtime_dirs:
        try:
            directory.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            logger.debug("Skipping creation of %s: %s", directory, exc)


def create_app() -> FastAPI:
    """Build and configure the FastAPI application instance."""
    settings = get_settings()
    _configure_logging(settings.log_level)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        _ensure_runtime_dirs(settings)
        logger.info("lulzVM API started on %s:%s", settings.host, settings.port)
        yield
        logger.info("lulzVM API shutting down")

    application = FastAPI(
        title="lulzVM API",
        version="2.0.0",
        description="Open source QEMU/KVM & LXC hypervisor platform",
        lifespan=lifespan,
    )

    application.add_middleware(
        RateLimiterMiddleware,
        limit_per_minute=settings.rate_limit_per_minute,
    )
    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.allowed_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=[
            "Content-Type",
            "X-API-Key",
            "Authorization",
            "X-Requested-With",
        ],
    )
    application.add_middleware(SecurityHeadersMiddleware)

    @application.get("/api/health", tags=["health"])
    def health_check() -> dict[str, str]:
        return {"status": "ok"}

    application.include_router(auth.router, prefix="/api/auth", tags=["auth"])
    application.include_router(nodes.router, prefix="/api/nodes", tags=["nodes"])
    application.include_router(vms.router, prefix="/api/vms", tags=["vms"])
    application.include_router(
        containers.router,
        prefix="/api/containers",
        tags=["containers"],
    )
    application.include_router(storage.router, prefix="/api/storage", tags=["storage"])
    application.include_router(network.router, prefix="/api/network", tags=["network"])

    if settings.static_dir.is_dir():
        application.mount(
            "/",
            StaticFiles(directory=str(settings.static_dir), html=True),
            name="static",
        )
    else:
        logger.warning("Static directory not found at %s", settings.static_dir)

    return application


app = create_app()
