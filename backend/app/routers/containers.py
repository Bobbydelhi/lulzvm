from app.errors import NotFound
from app.models import CreateContainerRequest, UpdateContainerRequest
from app.routers import Router, S
from app.runtime.lxc import templates

router = Router(prefix="/api/containers")


@router.get("")
async def list_containers(s: S) -> list[dict]:
    return await s.cts.all()


@router.get("/templates")
async def list_templates() -> list[dict]:
    return templates()


@router.post("", status_code=202)
async def create_container(req: CreateContainerRequest, s: S) -> dict:
    return {"upid": s.cts.create(req)}


@router.get("/{ctid}")
async def get_container(ctid: int, s: S) -> dict:
    return await s.cts.get(ctid)


@router.put("/{ctid}")
async def update_container(ctid: int, req: UpdateContainerRequest, s: S) -> dict:
    return await s.cts.update(ctid, req)


@router.get("/{ctid}/rrd")
async def container_rrd(ctid: int, s: S) -> dict:
    if ctid not in s.cts.repo.ids():
        raise NotFound(f"Container {ctid} not found")
    return s.resources.rrd(f"lxc/{ctid}")


@router.post("/{ctid}/start", status_code=202)
async def start_container(ctid: int, s: S) -> dict:
    return {"upid": await s.cts.start(ctid)}


@router.post("/{ctid}/shutdown", status_code=202)
async def shutdown_container(ctid: int, s: S) -> dict:
    return {"upid": await s.cts.shutdown(ctid)}


@router.post("/{ctid}/stop", status_code=202)
async def stop_container(ctid: int, s: S) -> dict:
    return {"upid": await s.cts.stop(ctid)}


@router.post("/{ctid}/reboot", status_code=202)
async def reboot_container(ctid: int, s: S) -> dict:
    return {"upid": await s.cts.reboot(ctid)}


@router.delete("/{ctid}", status_code=202)
async def delete_container(ctid: int, s: S) -> dict:
    return {"upid": await s.cts.delete(ctid)}
