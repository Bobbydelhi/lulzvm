"""Network interfaces and Linux bridges configuration router."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status

from app.api.dependencies import get_network_service
from app.core.guard import require_api_key
from app.domain.models import BridgeConfig, NetworkConfig, NetworkInterfaceModel
from app.infrastructure.system.node_monitor import NetworkService

router = APIRouter(dependencies=[Depends(require_api_key)])

NetworkServiceDep = Annotated[NetworkService, Depends(get_network_service)]


@router.get("/interfaces", response_model=list[NetworkInterfaceModel])
async def list_interfaces(
    service: NetworkServiceDep,
) -> list[NetworkInterfaceModel]:
    return service.list_interfaces()


@router.get("/bridges", response_model=list[BridgeConfig])
async def list_bridges(
    service: NetworkServiceDep,
) -> list[BridgeConfig]:
    return service.list_bridges()


@router.post("/bridges")
async def save_bridges(
    config: NetworkConfig,
    service: NetworkServiceDep,
) -> dict[str, object]:
    try:
        service.save_bridges(config)
        return {"status": "ok", "count": len(config.bridges)}
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.delete("/bridges/{name}")
async def delete_bridge(
    name: str,
    service: NetworkServiceDep,
) -> dict[str, str]:
    try:
        service.delete_bridge(name)
        return {"status": "deleted", "name": name}
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.post("/apply")
async def apply_network(
    service: NetworkServiceDep,
) -> dict[str, str]:
    try:
        await service.apply_bridges()
        return {"status": "ok"}
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )
