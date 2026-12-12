"""Storage pools, virtual disks, and streaming ISO management router."""

import logging
import os
import secrets
from pathlib import Path
from typing import Annotated

import aiofiles
from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile, status

from app.api.dependencies import get_storage_service
from app.core.config import get_settings
from app.core.guard import require_api_key, resolve_safe_path, validate_iso_magic_bytes
from app.domain.models import (
    CreateDiskRequest,
    DiskCreatedResponse,
    ISOUploadResponse,
    StoragePoolModel,
)
from app.infrastructure.system.node_monitor import StorageService

logger = logging.getLogger("lulzvm.api.storage")
router = APIRouter(dependencies=[Depends(require_api_key)])

_CHUNK_SIZE = 1024 * 1024
_MAGIC_PROBE_BYTES = 64 * 1024
StorageServiceDep = Annotated[StorageService, Depends(get_storage_service)]


@router.get("/", response_model=list[StoragePoolModel])
async def list_storage_pools(
    service: StorageServiceDep,
) -> list[StoragePoolModel]:
    return service.list_pools()


@router.get("/isos", response_model=list[str])
async def list_isos(
    service: StorageServiceDep,
) -> list[str]:
    return service.list_isos()


@router.post(
    "/create-disk",
    response_model=DiskCreatedResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_disk(
    req: CreateDiskRequest,
    service: StorageServiceDep,
) -> DiskCreatedResponse:
    try:
        return await service.create_disk(req)
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )


@router.post(
    "/upload-iso",
    response_model=ISOUploadResponse,
    status_code=status.HTTP_201_CREATED,
)
async def upload_iso(
    request: Request,
    file: Annotated[UploadFile, File(...)],
    service: StorageServiceDep,
) -> ISOUploadResponse:
    raw_name = file.filename or ""
    if not raw_name or "/" in raw_name or "\\" in raw_name or "\x00" in raw_name:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid ISO filename.",
        )

    settings = get_settings()
    images_dir = Path(service.get_images_dir())
    images_dir.mkdir(parents=True, exist_ok=True)

    try:
        dest_path = resolve_safe_path(images_dir, raw_name)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))

    if not dest_path.name.lower().endswith(".iso"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only .iso files are allowed.",
        )

    content_length_raw = request.headers.get("content-length")
    if content_length_raw:
        try:
            content_length = int(content_length_raw)
        except ValueError:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid Content-Length header.",
            )
        if content_length > settings.max_iso_upload_bytes + 1024 * 1024:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="ISO upload exceeds maximum permitted size.",
            )

    part_path = images_dir / f".{dest_path.name}.{secrets.token_hex(8)}.part"
    total_bytes = 0
    header_buf = bytearray()
    magic_validated = False

    try:
        async with aiofiles.open(part_path, "wb") as out_file:
            while True:
                chunk = await file.read(_CHUNK_SIZE)
                if not chunk:
                    break

                total_bytes += len(chunk)
                if total_bytes > settings.max_iso_upload_bytes:
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail="ISO upload exceeds maximum permitted size.",
                    )

                if len(header_buf) < _MAGIC_PROBE_BYTES:
                    needed = _MAGIC_PROBE_BYTES - len(header_buf)
                    header_buf.extend(chunk[:needed])

                if not magic_validated and len(header_buf) >= 32774:
                    validate_iso_magic_bytes(bytes(header_buf), dest_path.name)
                    magic_validated = True

                await out_file.write(chunk)

        if not magic_validated:
            validate_iso_magic_bytes(bytes(header_buf), dest_path.name)

        part_path.chmod(0o600)
        os.replace(part_path, dest_path)
    except HTTPException:
        part_path.unlink(missing_ok=True)
        raise
    except ValueError as exc:
        part_path.unlink(missing_ok=True)
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    except OSError as exc:
        part_path.unlink(missing_ok=True)
        logger.error("Failed writing ISO %s: %s", dest_path.name, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to persist uploaded ISO.",
        )
    finally:
        await file.close()

    logger.info("Uploaded ISO %s (%d bytes)", dest_path.name, total_bytes)
    return ISOUploadResponse(
        filename=dest_path.name,
        size_bytes=total_bytes,
        status="uploaded",
    )


@router.delete("/isos/{filename}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_iso(
    filename: str,
    service: StorageServiceDep,
) -> None:
    try:
        resolve_safe_path(Path(service.get_images_dir()), filename)
        service.delete_disk("local", filename)
    except (KeyError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.delete("/{pool_id}/{filename}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_storage_item(
    pool_id: str,
    filename: str,
    service: StorageServiceDep,
) -> None:
    try:
        service.delete_disk(pool_id, filename)
    except (KeyError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )
