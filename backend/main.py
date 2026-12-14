import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from app import __version__
from app.config import Settings
from app.errors import LulzError, lulz_error_handler, unhandled_error_handler
from app.logging_setup import configure_logging
from app.recovery import reconcile
from app.routers import containers, network, resources, storage, system, tasks, vms
from app.security import BodyLimit, SecurityHeaders
from app.services import build_services

log = logging.getLogger("lulzvm")
SAMPLE_INTERVAL = 10


async def _boot(app: FastAPI, svc, settings: Settings) -> None:
    """Adopt what survived a restart, then start the guests marked to start on boot."""
    if not settings.dev_fake:
        try:
            await reconcile(svc)
        except Exception:
            log.exception("Startup reconciliation failed")
    app.state.reconciled = True
    await asyncio.gather(svc.vms.autostart(), svc.cts.autostart())


async def _sampler(svc) -> None:
    while True:
        try:
            await svc.resources.sample()
        except Exception:
            log.exception("RRD sampling failed")
        await asyncio.sleep(SAMPLE_INTERVAL)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    configure_logging(settings.log_level, settings.log_format)
    svc = build_services(settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        dirs = (settings.config_dir, settings.data_dir, settings.images_dir, settings.vm_dir, settings.run_dir)
        for directory in dirs:
            try:
                directory.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                log.warning("Cannot create %s: %s", directory, exc)
        svc.tasks.load()
        if settings.dev_fake:
            if settings.dev_seed:
                from app.dev_fake import seed

                await seed(svc)
            log.warning("LULZVM_DEV_FAKE is on: no real VM or container will be started")
        background = [asyncio.create_task(_sampler(svc)), asyncio.create_task(_boot(app, svc, settings))]
        log.info("lulzVM %s ready on node %s", __version__, settings.node_name)
        yield
        log.info("Shutting down; running guests are left untouched")
        for task in background:
            task.cancel()
        await asyncio.gather(*background, return_exceptions=True)
        await svc.tasks.shutdown()
        if settings.dev_fake:
            await svc.runtime.close()

    docs = {} if settings.enable_docs else {"docs_url": None, "redoc_url": None, "openapi_url": None}
    app = FastAPI(title="lulzVM", version=__version__, lifespan=lifespan, redirect_slashes=False, **docs)
    app.state.settings, app.state.svc, app.state.reconciled = settings, svc, False
    app.add_middleware(BodyLimit, max_bytes=settings.max_body_bytes)
    app.add_middleware(SecurityHeaders)
    app.add_exception_handler(LulzError, lulz_error_handler)
    app.add_exception_handler(Exception, unhandled_error_handler)
    for module in (system, resources, vms, containers, tasks, storage, network):
        app.include_router(module.router)
    if settings.dev_fake:
        from app.dev_fake import dev_router

        app.include_router(dev_router())
    app.include_router(system.public)
    app.include_router(vms.ws_router)
    if settings.static_dir.is_dir():
        app.mount("/", StaticFiles(directory=settings.static_dir, html=True), name="static")
    return app


def __getattr__(name: str) -> FastAPI:
    """`uvicorn main:app` builds the application on first access; `python -m lulzvm` calls create_app itself."""
    if name == "app":
        globals()["app"] = create_app()
        return globals()["app"]
    raise AttributeError(name)
