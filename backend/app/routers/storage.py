from fastapi import File, UploadFile

from app.models import CreateDiskRequest
from app.routers import Router, S

router = Router(prefix="/api/storage")


@router.get("")
async def list_pools(s: S) -> list[dict]:
    return [s.storage.pool_view(p) for p in s.storage.pools()]


@router.get("/isos")
async def list_isos(s: S) -> list[str]:
    return s.storage.isos()


@router.post("/create-disk", status_code=201)
async def create_disk(req: CreateDiskRequest, s: S) -> dict:
    return await s.tasks.run("imgcreate", f"{req.pool_id}:{req.filename}", lambda log: s.storage.create_disk(req))


async def _upload(pool: str, file: UploadFile, s) -> dict:
    return await s.tasks.run(
        "imgupload", f"{pool}:{file.filename}",
        lambda log: s.storage.upload(pool, file, s.settings.max_iso_upload_bytes),
    )


@router.post("/upload-iso", status_code=201)
async def upload_iso(s: S, file: UploadFile = File(...)) -> dict:
    return await _upload("local", file, s)


@router.post("/{pool}/upload", status_code=201)
async def upload_to_pool(pool: str, s: S, file: UploadFile = File(...)) -> dict:
    return await _upload(pool, file, s)


@router.get("/{pool}/content")
async def pool_content(pool: str, s: S, content: str | None = None) -> list[dict]:
    return s.storage.content(pool, content)


async def _delete(pool: str, filename: str, s) -> None:
    async def op(log):
        s.storage.delete(pool, filename)

    await s.tasks.run("imgdelete", f"{pool}:{filename}", op)


@router.delete("/isos/{filename}", status_code=204)
async def delete_iso(filename: str, s: S) -> None:
    await _delete("local", filename, s)


@router.delete("/{pool}/{filename}", status_code=204)
async def delete_volume(pool: str, filename: str, s: S) -> None:
    await _delete(pool, filename, s)
