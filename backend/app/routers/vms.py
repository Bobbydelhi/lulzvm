import asyncio
import contextlib
import logging

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect

from app.errors import NotFound
from app.models import CreateVMRequest, Disk, Nic, ResizeDiskRequest, UpdateVMRequest
from app.routers import Router, S
from app.security import websocket_authorized

log = logging.getLogger("lulzvm.vnc")
router = Router(prefix="/api/vms")
ws_router = APIRouter()


@router.get("")
async def list_vms(s: S) -> list[dict]:
    return await s.vms.all()


@router.post("", status_code=201)
async def create_vm(req: CreateVMRequest, s: S) -> dict:
    return await s.vms.create(req)


@router.get("/{vmid}")
async def get_vm(vmid: int, s: S) -> dict:
    return await s.vms.get(vmid)


@router.put("/{vmid}")
async def update_vm(vmid: int, req: UpdateVMRequest, s: S) -> dict:
    return await s.vms.update(vmid, req)


@router.delete("/{vmid}", status_code=204)
async def delete_vm(vmid: int, s: S, purge: bool = True) -> None:
    await s.vms.delete(vmid, purge)


@router.get("/{vmid}/status")
async def vm_status(vmid: int, s: S) -> dict:
    return await s.vms.status(vmid)


@router.get("/{vmid}/rrd")
async def vm_rrd(vmid: int, s: S) -> dict:
    if vmid not in s.vms.repo.ids():
        raise NotFound(f"VM {vmid} not found")
    return s.resources.rrd(f"qemu/{vmid}")


@router.post("/{vmid}/start", status_code=202)
async def start_vm(vmid: int, s: S) -> dict:
    return {"upid": s.vms.start(vmid)}


@router.post("/{vmid}/shutdown", status_code=202)
async def shutdown_vm(vmid: int, s: S, timeout: int = Query(30, ge=1, le=600)) -> dict:
    return {"upid": s.vms.shutdown(vmid, timeout)}


@router.post("/{vmid}/stop", status_code=202)
async def stop_vm(vmid: int, s: S, force: bool = False, timeout: int = Query(30, ge=1, le=600)) -> dict:
    return {"upid": s.vms.stop(vmid) if force else s.vms.shutdown(vmid, timeout)}


@router.post("/{vmid}/reboot", status_code=202)
@router.post("/{vmid}/reset", status_code=202)
async def reboot_vm(vmid: int, s: S) -> dict:
    return {"upid": s.vms.reboot(vmid)}


@router.post("/{vmid}/disks", status_code=201)
async def add_disk(vmid: int, disk: Disk, s: S) -> dict:
    return await s.vms.add_disk(vmid, disk)


@router.delete("/{vmid}/disks/{disk_id}", status_code=204)
async def delete_disk(vmid: int, disk_id: str, s: S, delete_file: bool = False) -> None:
    await s.vms.delete_disk(vmid, disk_id, delete_file)


@router.post("/{vmid}/disks/{disk_id}/resize")
async def resize_disk(vmid: int, disk_id: str, req: ResizeDiskRequest, s: S) -> dict:
    return await s.vms.resize_disk(vmid, disk_id, req.size_gb)


@router.post("/{vmid}/nics", status_code=201)
async def add_nic(vmid: int, nic: Nic, s: S) -> dict:
    return await s.vms.add_nic(vmid, nic)


@router.put("/{vmid}/nics/{nic_id}")
async def update_nic(vmid: int, nic_id: str, nic: Nic, s: S) -> dict:
    return await s.vms.update_nic(vmid, nic_id, nic)


@router.delete("/{vmid}/nics/{nic_id}", status_code=204)
async def delete_nic(vmid: int, nic_id: str, s: S) -> None:
    await s.vms.delete_nic(vmid, nic_id)


@ws_router.websocket("/api/vms/{vmid}/vnc")
async def vnc_proxy(ws: WebSocket, vmid: int) -> None:
    if not websocket_authorized(ws):
        await ws.close(code=1008)
        return
    offered = [p.strip() for p in ws.headers.get("sec-websocket-protocol", "").split(",")]
    await ws.accept(subprotocol="binary" if "binary" in offered else None)
    runtime = ws.app.state.svc.runtime
    if not runtime.is_running(vmid):
        await ws.close(code=1011, reason="VM is not running")
        return
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(str(runtime.vnc_path(vmid))), 5)
    except (OSError, TimeoutError) as exc:
        log.warning("VNC socket of VM %s unavailable: %s", vmid, exc)
        await ws.close(code=1011, reason="VNC unavailable")
        return

    async def ws_to_vnc() -> None:
        try:
            while True:
                writer.write(await ws.receive_bytes())
                await writer.drain()
        except (WebSocketDisconnect, OSError, RuntimeError):
            pass

    async def vnc_to_ws() -> None:
        try:
            while data := await reader.read(65536):
                await ws.send_bytes(data)
        except (WebSocketDisconnect, OSError, RuntimeError):
            pass

    pumps = [asyncio.create_task(ws_to_vnc()), asyncio.create_task(vnc_to_ws())]
    try:
        await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for pump in pumps:
            pump.cancel()
        writer.close()
        with contextlib.suppress(RuntimeError, WebSocketDisconnect):
            await ws.close()
