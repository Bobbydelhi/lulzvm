import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from app import __version__
from app.config import Settings
from app.errors import LulzError, lulz_error_handler, unhandled_error_handler
from app.routers import containers, network, resources, storage, system, tasks, vms
from app.security import SecurityHeaders
from app.services import build_services

log = logging.getLogger("lulzvm")
SAMPLE_INTERVAL = 10


async def _sampler(svc) -> None:
    while True:
        try:
            await svc.resources.sample()
        except Exception:
            log.exception("RRD sampling failed")
        await asyncio.sleep(SAMPLE_INTERVAL)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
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
            from app.dev_fake import seed

            await seed(svc)
            log.warning("LULZVM_DEV_FAKE is on: no real VM or container will be started")
        background = [
            asyncio.create_task(_sampler(svc)),
            asyncio.create_task(svc.vms.autostart()),
            asyncio.create_task(svc.cts.autostart()),
        ]
        log.info("lulzVM %s ready on node %s", __version__, settings.node_name)
        yield
        for task in background:
            task.cancel()
        await asyncio.gather(*background, return_exceptions=True)
        if settings.dev_fake:
            await svc.runtime.close()

    app = FastAPI(title="lulzVM", version=__version__, lifespan=lifespan, redirect_slashes=False)
    app.state.settings, app.state.svc = settings, svc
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


app = create_app()
