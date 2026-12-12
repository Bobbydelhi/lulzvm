"""Virtual Machine REST API and VNC WebSocket proxy router."""

import asyncio
import logging
from typing import Annotated

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    WebSocket,
    WebSocketDisconnect,
    status,
)

from app.api.dependencies import get_vm_service
from app.core.guard import (
    require_api_key,
    select_websocket_subprotocol,
    verify_websocket_api_key,
)
from app.domain.models import (
    CreateVMRequest,
    UpdateVMRequest,
    VirtualMachine,
    VMResponse,
)
from app.services.vm_service import (
    HypervisorOperationError,
    VMConflictError,
    VMNotFoundError,
    VMService,
)

logger = logging.getLogger("lulzvm.api.vms")
router = APIRouter()

VMServiceDep = Annotated[VMService, Depends(get_vm_service)]


def _to_vm_response(vm: VirtualMachine | VMResponse) -> VMResponse:
    if isinstance(vm, VMResponse):
        return vm
    return VMResponse.from_domain(vm)


@router.get(
    "/",
    response_model=list[VMResponse],
    dependencies=[Depends(require_api_key)],
)
async def list_vms(service: VMServiceDep) -> list[VMResponse]:
    vms = service.get_all()
    return [_to_vm_response(vm) for vm in vms]


@router.post(
    "/",
    response_model=VMResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_api_key)],
)
async def create_vm(
    req: CreateVMRequest,
    service: VMServiceDep,
) -> VMResponse:
    try:
        vm = req.to_domain()
        created = service.create(vm)
        return _to_vm_response(created)
    except VMConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except ValueError as exc:
        msg = str(exc)
        code = (
            status.HTTP_409_CONFLICT
            if "already exists" in msg.lower()
            else status.HTTP_400_BAD_REQUEST
        )
        raise HTTPException(status_code=code, detail=msg)


@router.get(
    "/{vmid}",
    response_model=VMResponse,
    dependencies=[Depends(require_api_key)],
)
async def get_vm(
    vmid: int,
    service: VMServiceDep,
) -> VMResponse:
    try:
        vm = service.get_by_id(vmid)
    except VMNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    if not vm:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"VM {vmid} not found",
        )
    return _to_vm_response(vm)


@router.put(
    "/{vmid}",
    response_model=VMResponse,
    dependencies=[Depends(require_api_key)],
)
async def update_vm(
    vmid: int,
    req: UpdateVMRequest,
    service: VMServiceDep,
) -> VMResponse:
    try:
        updated = service.update(vmid, req)
        return _to_vm_response(updated)
    except (VMNotFoundError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except VMConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.post(
    "/{vmid}/start",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_api_key)],
)
async def start_vm(
    vmid: int,
    service: VMServiceDep,
) -> None:
    try:
        await service.start(vmid)
    except (VMNotFoundError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except VMConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except (HypervisorOperationError, RuntimeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )
    except ValueError as exc:
        msg = str(exc)
        code = (
            status.HTTP_404_NOT_FOUND
            if "not found" in msg.lower()
            else status.HTTP_400_BAD_REQUEST
        )
        raise HTTPException(status_code=code, detail=msg)


@router.post(
    "/{vmid}/stop",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_api_key)],
)
async def stop_vm(
    vmid: int,
    service: VMServiceDep,
    force: bool = False,
) -> None:
    try:
        await service.stop(vmid, force=force)
    except (VMNotFoundError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except VMConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except (HypervisorOperationError, RuntimeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )
    except ValueError as exc:
        msg = str(exc)
        code = (
            status.HTTP_404_NOT_FOUND
            if "not found" in msg.lower()
            else status.HTTP_400_BAD_REQUEST
        )
        raise HTTPException(status_code=code, detail=msg)


@router.post(
    "/{vmid}/reset",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_api_key)],
)
async def reset_vm(
    vmid: int,
    service: VMServiceDep,
) -> None:
    try:
        await service.reset(vmid)
    except (VMNotFoundError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except VMConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except (HypervisorOperationError, RuntimeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )
    except ValueError as exc:
        msg = str(exc)
        code = (
            status.HTTP_404_NOT_FOUND
            if "not found" in msg.lower()
            else status.HTTP_400_BAD_REQUEST
        )
        raise HTTPException(status_code=code, detail=msg)


@router.delete(
    "/{vmid}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_api_key)],
)
async def delete_vm(
    vmid: int,
    service: VMServiceDep,
) -> None:
    try:
        service.delete(vmid)
    except (VMNotFoundError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except VMConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except ValueError as exc:
        msg = str(exc)
        code = (
            status.HTTP_409_CONFLICT
            if "running" in msg.lower()
            else status.HTTP_400_BAD_REQUEST
        )
        raise HTTPException(status_code=code, detail=msg)


@router.websocket("/{vmid}/vnc")
async def vnc_proxy(
    websocket: WebSocket,
    vmid: int,
    service: VMServiceDep,
) -> None:
    """Bidirectional WebSocket-to-TCP proxy bound strictly to localhost VNC port."""
    if not verify_websocket_api_key(websocket):
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    subprotocol = select_websocket_subprotocol(websocket)
    await websocket.accept(subprotocol=subprotocol)

    try:
        vm = service.get_by_id(vmid)
    except VMNotFoundError:
        vm = None

    if not vm or not vm.is_running():
        await websocket.close(
            code=status.WS_1011_INTERNAL_ERROR,
            reason="VM is not running",
        )
        return

    vnc_port = service.get_vnc_port(vmid)
    if not vnc_port:
        await websocket.close(
            code=status.WS_1011_INTERNAL_ERROR,
            reason="VNC port is not available",
        )
        return

    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection("127.0.0.1", vnc_port),
            timeout=5.0,
        )
    except (OSError, TimeoutError) as exc:
        logger.warning("VNC TCP connection failed for VM %s on port %s: %s", vmid, vnc_port, exc)
        await websocket.close(
            code=status.WS_1011_INTERNAL_ERROR,
            reason="VNC service unavailable",
        )
        return

    async def ws_to_tcp() -> None:
        try:
            while True:
                data = await websocket.receive_bytes()
                writer.write(data)
                await writer.drain()
        except (WebSocketDisconnect, OSError, RuntimeError):
            pass

    async def tcp_to_ws() -> None:
        try:
            while True:
                data = await reader.read(65536)
                if not data:
                    break
                await websocket.send_bytes(data)
        except (WebSocketDisconnect, OSError, RuntimeError):
            pass

    tasks = [
        asyncio.create_task(ws_to_tcp()),
        asyncio.create_task(tcp_to_ws()),
    ]
    try:
        _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
    finally:
        writer.close()
        try:
            await writer.wait_closed()
        except OSError:
            pass
        try:
            await websocket.close()
        except (RuntimeError, WebSocketDisconnect):
            pass
