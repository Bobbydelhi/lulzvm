from app.errors import BadRequest
from app.models import BridgeConfig, NetworkConfig
from app.routers import Router, S

router = Router(prefix="/api/network")


@router.get("")
async def list_network(s: S) -> list[dict]:
    return s.network.unified()


@router.get("/interfaces")
async def list_interfaces(s: S) -> list[dict]:
    return s.network.interfaces()


@router.get("/bridges")
async def list_bridges(s: S) -> list[BridgeConfig]:
    return s.network.bridges()


@router.put("/bridges/{name}")
async def put_bridge(name: str, bridge: BridgeConfig, s: S) -> BridgeConfig:
    if bridge.name != name:
        raise BadRequest("Bridge name in the body does not match the URL")
    return s.network.upsert(bridge)


@router.post("/bridges")
async def replace_bridges(config: NetworkConfig, s: S) -> dict:
    """Legacy full replacement; the UI uses PUT/DELETE per bridge."""
    s.network.save(config.bridges)
    return {"status": "ok", "count": len(config.bridges)}


@router.delete("/bridges/{name}", status_code=204)
async def delete_bridge(name: str, s: S) -> None:
    s.network.delete(name)


@router.post("/apply", status_code=202)
async def apply_network(s: S) -> dict:
    return {"upid": s.tasks.start("srvreload", "networking", s.network.apply)}
