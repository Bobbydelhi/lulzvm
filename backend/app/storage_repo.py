import logging
import os
import tempfile
import tomllib
from pathlib import Path
from typing import Generic, TypeVar

import tomli_w
from pydantic import BaseModel

log = logging.getLogger("lulzvm.repo")
T = TypeVar("T", bound=BaseModel)


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def write_toml(path: Path, data: dict) -> None:
    atomic_write(path, tomli_w.dumps(data).encode())


def read_toml(path: Path) -> dict:
    return tomllib.loads(path.read_text("utf-8"))


class TomlRepo(Generic[T]):
    """One `<id>.toml` file per entity."""

    def __init__(self, directory: Path, model: type[T], key: str):
        self.dir, self.model, self.key = directory, model, key

    def _path(self, ident: int) -> Path:
        return self.dir / f"{ident}.toml"

    def get(self, ident: int) -> T | None:
        path = self._path(ident)
        return self._load(path) if path.exists() else None

    def all(self) -> list[T]:
        items = (self._load(p) for p in sorted(self.dir.glob("*.toml"))) if self.dir.is_dir() else ()
        return sorted((i for i in items if i is not None), key=lambda i: getattr(i, self.key))

    def ids(self) -> set[int]:
        return {i for p in self.dir.glob("*.toml") if p.stem.isdigit() and (i := int(p.stem))} if self.dir.is_dir() else set()

    def save(self, item: T) -> None:
        write_toml(self._path(getattr(item, self.key)), item.model_dump(mode="json", exclude_none=True))

    def delete(self, ident: int) -> None:
        self._path(ident).unlink(missing_ok=True)

    def _load(self, path: Path) -> T | None:
        try:
            return self.model.model_validate(read_toml(path))
        except (OSError, ValueError) as exc:
            log.error("Skipping unreadable config %s: %s", path, exc)
            return None
