"""LXC containers REST API router."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status

from app.api.dependencies import get_container_service
from app.core.guard import require_api_key
from app.domain.models import ContainerResponse, CreateContainerRequest, LXCContainer
from app.infrastructure.system.node_monitor import (
    ContainerConflictError,
    ContainerNotFoundError,
    ContainerOperationError,
    ContainerService,
)

router = APIRouter(dependencies=[Depends(require_api_key)])

ContainerServiceDep = Annotated[ContainerService, Depends(get_container_service)]


def _to_container_response(ct: LXCContainer | ContainerResponse) -> ContainerResponse:
    if isinstance(ct, ContainerResponse):
        return ct
    return ContainerResponse.from_domain(ct)


@router.get("/", response_model=list[ContainerResponse])
async def list_containers(
    service: ContainerServiceDep,
) -> list[ContainerResponse]:
    containers = service.get_all()
    return [_to_container_response(ct) for ct in containers]


@router.post(
    "/",
    response_model=ContainerResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_container(
    req: CreateContainerRequest,
    service: ContainerServiceDep,
) -> ContainerResponse:
    try:
        created: LXCContainer = await service.create(req)
        return _to_container_response(created)
    except ContainerConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    except (ContainerOperationError, RuntimeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )


@router.get("/{ctid}", response_model=ContainerResponse)
async def get_container(
    ctid: int,
    service: ContainerServiceDep,
) -> ContainerResponse:
    try:
        ct = service.get_by_id(ctid)
    except ContainerNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    if not ct:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Container {ctid} not found",
        )
    return _to_container_response(ct)


@router.post("/{ctid}/start", status_code=status.HTTP_204_NO_CONTENT)
async def start_container(
    ctid: int,
    service: ContainerServiceDep,
) -> None:
    try:
        await service.start(ctid)
    except (ContainerNotFoundError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ContainerConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except (ContainerOperationError, RuntimeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )


@router.post("/{ctid}/stop", status_code=status.HTTP_204_NO_CONTENT)
async def stop_container(
    ctid: int,
    service: ContainerServiceDep,
) -> None:
    try:
        await service.stop(ctid)
    except (ContainerNotFoundError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ContainerConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except (ContainerOperationError, RuntimeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )


@router.delete("/{ctid}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_container(
    ctid: int,
    service: ContainerServiceDep,
) -> None:
    try:
        await service.delete(ctid)
    except (ContainerNotFoundError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ContainerConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except (ContainerOperationError, RuntimeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )
