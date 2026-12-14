import logging
import os
import shutil
from pathlib import Path

import aiofiles
from fastapi import UploadFile

from app.errors import BadRequest, Conflict, NotFound, OperationFailed
from app.models import CreateDiskRequest, DiskFormat, StoragePool
from app.runtime import run
from app.storage_repo import read_toml

log = logging.getLogger("lulzvm.storage")
GiB = 1024**3
ISO_MAGIC_OFFSET = 32769
ISO_PROBE = ISO_MAGIC_OFFSET + 5


def check_iso_header(header: bytes) -> None:
    if len(header) < ISO_PROBE:
        raise BadRequest("File is too small to be a valid ISO-9660 image")
    if header[ISO_MAGIC_OFFSET:ISO_PROBE] not in (b"CD001", b"BEA01"):
        raise BadRequest("Invalid ISO-9660 signature (missing CD001 volume descriptor)")


def safe_name(name: str) -> str:
    """Reject anything but a plain, non-hidden file name."""
    if not name or len(name) > 128 or name.startswith(".") or name in (".", "..") or any(c in name for c in "/\\\x00"):
        raise BadRequest(f"Invalid file name: {name!r}")
    return name


async def qemu_img_create(path: Path, fmt: str, size_gb: int) -> None:
    rc, out = await run("qemu-img", "create", "-f", fmt, str(path), f"{size_gb}G")
    if rc != 0:
        raise OperationFailed(f"qemu-img create failed: {out}")


async def qemu_img_resize(path: Path, size_gb: int) -> None:
    rc, out = await run("qemu-img", "resize", str(path), f"{size_gb}G")
    if rc != 0:
        raise OperationFailed(f"qemu-img resize failed: {out}")


def _mark_sparse_on_windows(fileobj) -> None:
    """Without this, growing a file past its allocated size on Windows zero-fills
    the new range synchronously (no true sparse holes like ftruncate on Linux),
    so creating a 100 GB dev-fake disk can block for minutes. FSCTL_SET_SPARSE
    tells NTFS to track the extension as a hole instead."""
    if os.name != "nt":
        return
    import ctypes
    import msvcrt

    FSCTL_SET_SPARSE = 0x900C4
    handle = msvcrt.get_osfhandle(fileobj.fileno())
    bytes_returned = ctypes.c_ulong(0)
    ctypes.windll.kernel32.DeviceIoControl(
        handle, FSCTL_SET_SPARSE, None, 0, None, 0, ctypes.byref(bytes_returned), None
    )


async def sparse_resize(path: Path, size_gb: int) -> None:
    with path.open("r+b") as f:
        _mark_sparse_on_windows(f)
        f.truncate(size_gb * GiB)


async def sparse_create(path: Path, fmt: str, size_gb: int) -> None:
    """Dev-fake imager: a sparse file, no qemu-img needed."""
    with path.open("xb") as f:
        _mark_sparse_on_windows(f)
        f.truncate(size_gb * GiB)


class StorageService:
    def __init__(self, config_dir: Path, images_dir: Path, vm_repo, imager=qemu_img_create, resizer=qemu_img_resize):
        self.config_path = config_dir / "storage.toml"
        self.images_dir, self.vm_repo, self.imager, self.resizer = images_dir, vm_repo, imager, resizer

    def pools(self) -> list[StoragePool]:
        if not self.config_path.exists():
            return [StoragePool(id="local", name="Local Directory", path=str(self.images_dir))]
        try:
            return [StoragePool.model_validate(p) for p in read_toml(self.config_path).get("pools", [])]
        except (OSError, ValueError) as exc:
            raise OperationFailed(f"Cannot read {self.config_path}: {exc}") from exc

    def pool(self, pool_id: str) -> StoragePool:
        for p in self.pools():
            if p.id == pool_id:
                return p
        raise NotFound(f"Storage pool '{pool_id}' not found")

    def path(self, pool_id: str) -> Path:
        return Path(self.pool(pool_id).path)

    def iso_dir(self) -> Path:
        return self.path("local")

    def pool_view(self, pool: StoragePool) -> dict:
        view = pool.model_dump() | {"content": ["iso", "images"], "active": pool.enabled}
        target = Path(pool.path)
        try:
            usage = shutil.disk_usage(target if target.exists() else target.parent)
            view |= {k: round(v / GiB, 2) for k, v in
                     (("total_gb", usage.total), ("used_gb", usage.used), ("free_gb", usage.free))}
        except OSError as exc:
            log.warning("No disk usage for pool %s: %s", pool.id, exc)
        return view

    def used_by(self, pool_id: str, filename: str) -> list[int]:
        return sorted(
            vm.vmid for vm in self.vm_repo.all()
            if any(d.storage == pool_id and d.file == filename for d in vm.hardware.disks)
            or (pool_id == "local" and vm.boot.cdrom == filename)
        )

    def content(self, pool_id: str, kind: str | None = None) -> list[dict]:
        directory = self.path(pool_id)
        items = []
        for entry in sorted(directory.iterdir()) if directory.is_dir() else []:
            if not entry.is_file() or entry.name.startswith("."):
                continue
            iso = entry.suffix.lower() == ".iso"
            content = "iso" if iso else "images"
            if kind and kind != content:
                continue
            st = entry.stat()
            owner = entry.name.split("-") if entry.name.startswith("vm-") else []
            items.append({
                "volid": f"{pool_id}:{content}/{entry.name}", "name": entry.name, "content": content,
                "format": "iso" if iso else entry.suffix.lstrip(".").lower() or "raw",
                "size": st.st_size, "ctime": int(st.st_ctime),
                "vmid": int(owner[1]) if len(owner) > 2 and owner[1].isdigit() else None,
                "used_by": self.used_by(pool_id, entry.name),
            })
        return items

    def isos(self) -> list[str]:
        return [i["name"] for i in self.content("local", "iso")]

    def require_iso(self, name: str) -> None:
        if name not in self.isos():
            raise BadRequest(f"ISO '{name}' does not exist in the local storage")

    async def create_image(self, pool_id: str, filename: str, size_gb: int, fmt: DiskFormat) -> Path:
        directory = self.path(pool_id)
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / safe_name(filename)
        if target.exists():
            raise Conflict(f"{pool_id}:{filename} already exists")
        free = shutil.disk_usage(directory).free
        if fmt == DiskFormat.raw and size_gb * GiB > free:
            raise BadRequest(f"Not enough free space in pool '{pool_id}' for a {size_gb} GB raw image")
        try:
            await self.imager(target, fmt.value, size_gb)
        except FileExistsError:
            raise Conflict(f"{pool_id}:{filename} already exists") from None
        except OSError as exc:
            target.unlink(missing_ok=True)
            raise OperationFailed(f"Cannot create {pool_id}:{filename}: {exc.strerror or exc}") from exc
        except BaseException:
            target.unlink(missing_ok=True)
            raise
        target.chmod(0o600)
        return target

    async def resize_image(self, pool_id: str, filename: str, size_gb: int) -> None:
        await self.resizer(self.path(pool_id) / safe_name(filename), size_gb)

    async def create_disk(self, req: CreateDiskRequest) -> dict:
        path = await self.create_image(req.pool_id, req.filename, req.size_gb, req.format)
        return {
            "pool_id": req.pool_id, "filename": req.filename, "path": str(path),
            "status": "created", "format": req.format.value, "size_gb": req.size_gb,
        }

    def delete(self, pool_id: str, filename: str) -> None:
        target = self.path(pool_id) / safe_name(filename)
        if not target.is_file():
            raise NotFound(f"{pool_id}:{filename} not found")
        if users := self.used_by(pool_id, filename):
            raise Conflict(f"{filename} is used by VM {', '.join(map(str, users))}")
        target.unlink()

    async def upload(self, pool_id: str, file: UploadFile, max_bytes: int) -> dict:
        name = safe_name(file.filename or "")
        if not name.lower().endswith(".iso"):
            raise BadRequest("Only .iso files are allowed")
        directory = self.path(pool_id)
        directory.mkdir(parents=True, exist_ok=True)
        dest = directory / name
        if dest.exists():
            raise Conflict(f"{name} already exists in pool '{pool_id}'")
        part = directory / f".{name}.{os.getpid()}.part"
        total, header = 0, b""
        try:
            async with aiofiles.open(part, "wb") as out:
                while chunk := await file.read(1024 * 1024):
                    total += len(chunk)
                    if total > max_bytes:
                        raise BadRequest("ISO upload exceeds the maximum permitted size")
                    if len(header) < ISO_PROBE:
                        header += chunk[: ISO_PROBE - len(header)]
                    await out.write(chunk)
            check_iso_header(header)
            part.chmod(0o600)
            if dest.exists():
                raise Conflict(f"{name} already exists in pool '{pool_id}'")
            os.replace(part, dest)
        finally:
            part.unlink(missing_ok=True)
            await file.close()
        return {"filename": name, "size_bytes": total, "status": "uploaded"}
