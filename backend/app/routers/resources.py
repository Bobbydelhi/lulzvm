from typing import Literal

from fastapi import Query

from app.routers import Router, S

router = Router(prefix="/api")


@router.get("/cluster/resources")
async def cluster_resources(s: S, type: Literal["node", "qemu", "lxc", "storage"] | None = None) -> list[dict]:
    return await s.resources.snapshot(type)


@router.get("/cluster/nextid")
async def next_id(s: S) -> dict:
    return {"vmid": s.resources.next_id()}


@router.get("/node/status")
async def node_status(s: S) -> dict:
    return await s.node.status()


@router.get("/node/rrd")
async def node_rrd(s: S) -> dict:
    return s.resources.rrd("node")


@router.get("/nodes")
async def node_legacy(s: S) -> dict:
    return await s.node.legacy_stats()
