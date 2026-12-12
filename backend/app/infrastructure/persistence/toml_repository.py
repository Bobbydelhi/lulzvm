"""TOML persistence repositories with mtime cache, RLock, and atomic writes."""

import logging
import math
import os
import re
import tempfile
import threading
import tomllib
from collections.abc import Mapping
from datetime import date, datetime, time
from enum import Enum
from pathlib import Path

from pydantic import ValidationError

from app.domain.models import (
    BootConfig,
    ContainerStatus,
    LXCContainer,
    VirtualMachine,
    VMHardware,
    VMOptions,
    VMStatus,
)
from app.ports.repository import IContainerRepository, IVMRepository

try:
    import tomli_w as _tomli_w
except ImportError:  # pragma: no cover - fallback exercised when tomli_w is absent
    _tomli_w = None

logger = logging.getLogger("lulzvm.persistence")

_BARE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def _sanitize_toml_value(value: object) -> object:
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, Mapping):
        cleaned: dict[str, object] = {}
        for k, v in value.items():
            if v is not None:
                cleaned[str(k)] = _sanitize_toml_value(v)
        return cleaned
    if isinstance(value, (list, tuple)):
        return [_sanitize_toml_value(item) for item in value if item is not None]
    return value


def _format_toml_key(key: str) -> str:
    if _BARE_KEY_RE.fullmatch(key):
        return key
    return _format_toml_string(key)


def _format_toml_string(value: str) -> str:
    out: list[str] = ['"']
    for ch in value:
        code = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\b":
            out.append("\\b")
        elif ch == "\t":
            out.append("\\t")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\f":
            out.append("\\f")
        elif ch == "\r":
            out.append("\\r")
        elif code < 0x20 or code == 0x7F:
            out.append(f"\\u{code:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _format_inline_value(value: object) -> str:
    if isinstance(value, Enum):
        value = value.value
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if math.isnan(value):
            return "nan"
        if math.isinf(value):
            return "inf" if value > 0 else "-inf"
        return repr(value)
    if isinstance(value, str):
        return _format_toml_string(value)
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    if isinstance(value, list):
        formatted_items = [_format_inline_value(item) for item in value]
        return "[" + ", ".join(formatted_items) + "]"
    if isinstance(value, Mapping):
        pairs = [f"{_format_toml_key(str(k))} = {_format_inline_value(v)}" for k, v in value.items()]
        return "{ " + ", ".join(pairs) + " }"
    raise TypeError(f"Unsupported TOML value type: {type(value).__name__}")


def _is_array_of_tables(value: object) -> bool:
    return (
        isinstance(value, list)
        and len(value) > 0
        and all(isinstance(item, Mapping) for item in value)
    )


def _emit_table(lines: list[str], table: Mapping[str, object], prefix: list[str]) -> None:
    scalars: list[tuple[str, object]] = []
    subtables: list[tuple[str, Mapping[str, object]]] = []
    array_tables: list[tuple[str, list[Mapping[str, object]]]] = []

    for raw_key, val in table.items():
        key = str(raw_key)
        if isinstance(val, Mapping):
            subtables.append((key, val))
        elif _is_array_of_tables(val):
            assert isinstance(val, list)
            array_tables.append((key, val))
        else:
            scalars.append((key, val))

    for key, val in scalars:
        lines.append(f"{_format_toml_key(key)} = {_format_inline_value(val)}")

    for key, subtable in subtables:
        header = ".".join(_format_toml_key(part) for part in [*prefix, key])
        if lines and lines[-1] != "":
            lines.append("")
        lines.append(f"[{header}]")
        _emit_table(lines, subtable, [*prefix, key])

    for key, items in array_tables:
        header = ".".join(_format_toml_key(part) for part in [*prefix, key])
        for item in items:
            if lines and lines[-1] != "":
                lines.append("")
            lines.append(f"[[{header}]]")
            _emit_table(lines, item, [*prefix, key])


def dumps_toml(data: Mapping[str, object]) -> str:
    """Serialize a nested mapping to TOML using tomli_w when available or a pure-Python serializer."""
    cleaned = _sanitize_toml_value(data)
    if not isinstance(cleaned, Mapping):
        raise TypeError("Top-level TOML structure must be a mapping")
    if _tomli_w is not None:
        return _tomli_w.dumps(dict(cleaned))
    lines: list[str] = []
    _emit_table(lines, cleaned, [])
    return "\n".join(lines) + ("\n" if lines else "")


def atomic_write_toml(path: Path, data: Mapping[str, object]) -> None:
    """Atomically write TOML data with 0o600 permissions, fsync, and os.replace."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = dumps_toml(data).encode("utf-8")

    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=target.parent,
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = Path(tmp_file.name)
            os.fchmod(tmp_file.fileno(), 0o600)
            tmp_file.write(payload)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())

        os.replace(tmp_path, target)
        os.chmod(target, 0o600)
        tmp_path = None

        try:
            dir_fd = os.open(target.parent, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


class TomlVMRepository(IVMRepository):
    def __init__(self, config_dir: str | Path = "/etc/lulzvm/vms"):
        self.config_dir = Path(config_dir)
        self._lock = threading.RLock()
        self._cache: dict[int, tuple[int, int, VirtualMachine]] = {}
        try:
            self.config_dir.mkdir(parents=True, exist_ok=True)
        except PermissionError:
            logger.warning("Cannot pre-create VM config directory %s", self.config_dir)

    def _to_domain(self, data: dict[str, object]) -> VirtualMachine:
        vm_data = data.get("vm", {})
        hw_data = data.get("hardware", {})
        boot_data = data.get("boot", {})
        opt_data = data.get("options", {})

        if not isinstance(vm_data, Mapping):
            raise TypeError("Invalid TOML VM section")

        return VirtualMachine(
            vmid=int(vm_data["vmid"]),
            name=str(vm_data["name"]),
            status=VMStatus(str(vm_data.get("status", "stopped"))),
            created=str(vm_data["created"]) if vm_data.get("created") is not None else None,
            hardware=VMHardware.model_validate(hw_data if isinstance(hw_data, Mapping) else {}),
            boot=BootConfig.model_validate(boot_data if isinstance(boot_data, Mapping) else {}),
            options=VMOptions.model_validate(opt_data if isinstance(opt_data, Mapping) else {}),
        )

    def _to_dict(self, vm: VirtualMachine) -> dict[str, object]:
        vm_section: dict[str, object] = {
            "vmid": vm.vmid,
            "name": vm.name,
            "status": vm.status.value,
        }
        if vm.created is not None:
            vm_section["created"] = vm.created

        return {
            "vm": vm_section,
            "hardware": vm.hardware.model_dump(mode="json"),
            "boot": vm.boot.model_dump(mode="json", exclude_none=True),
            "options": vm.options.model_dump(mode="json", exclude_none=True),
        }

    def _read_cached(self, entity_id: int, path: Path) -> VirtualMachine | None:
        try:
            st = path.stat()
        except FileNotFoundError:
            self._cache.pop(entity_id, None)
            return None

        cached = self._cache.get(entity_id)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            return cached[2].model_copy(deep=True)

        with open(path, "rb") as f:
            data = tomllib.load(f)
        model = self._to_domain(data)
        self._cache[entity_id] = (st.st_mtime_ns, st.st_size, model.model_copy(deep=True))
        return model

    def get_by_id(self, vmid: int) -> VirtualMachine | None:
        if vmid < 0:
            return None
        path = self.config_dir / f"{vmid}.toml"
        with self._lock:
            return self._read_cached(vmid, path)

    def get_all(self) -> list[VirtualMachine]:
        with self._lock:
            if not self.config_dir.exists():
                self._cache.clear()
                return []

            vms: list[VirtualMachine] = []
            seen_ids: set[int] = set()
            for toml_file in sorted(self.config_dir.glob("*.toml")):
                if not toml_file.stem.isdigit():
                    continue
                vmid = int(toml_file.stem)
                try:
                    vm = self._read_cached(vmid, toml_file)
                    if vm is not None:
                        seen_ids.add(vmid)
                        vms.append(vm)
                except (OSError, tomllib.TOMLDecodeError, ValidationError, ValueError, TypeError, KeyError) as exc:
                    logger.warning("Skipping invalid VM config %s: %s", toml_file, exc)

            for stale_id in list(self._cache):
                if stale_id not in seen_ids:
                    self._cache.pop(stale_id, None)

            vms.sort(key=lambda item: item.vmid)
            return vms

    def save(self, vm: VirtualMachine) -> None:
        path = self.config_dir / f"{vm.vmid}.toml"
        with self._lock:
            atomic_write_toml(path, self._to_dict(vm))
            st = path.stat()
            self._cache[vm.vmid] = (st.st_mtime_ns, st.st_size, vm.model_copy(deep=True))

    def delete(self, vmid: int) -> None:
        if vmid < 0:
            return
        path = self.config_dir / f"{vmid}.toml"
        with self._lock:
            self._cache.pop(vmid, None)
            path.unlink(missing_ok=True)


class TomlContainerRepository(IContainerRepository):
    def __init__(self, config_dir: str | Path = "/etc/lulzvm/containers"):
        self.config_dir = Path(config_dir)
        self._lock = threading.RLock()
        self._cache: dict[int, tuple[int, int, LXCContainer]] = {}
        try:
            self.config_dir.mkdir(parents=True, exist_ok=True)
        except PermissionError:
            logger.warning("Cannot pre-create container config directory %s", self.config_dir)

    def _to_domain(self, data: dict[str, object]) -> LXCContainer:
        ct_section = data.get("container", {})
        if not isinstance(ct_section, Mapping):
            raise TypeError("Invalid TOML container section")

        # Support both unified [container] section and legacy multi-section format
        if "template" in ct_section or "memory_mb" in ct_section:
            return LXCContainer.model_validate(dict(ct_section))

        os_sec = data.get("os", {})
        res_sec = data.get("resources", {})
        net_sec = data.get("network", [])
        opt_sec = data.get("options", {})

        net_first = net_sec[0] if isinstance(net_sec, list) and net_sec and isinstance(net_sec[0], Mapping) else {}

        return LXCContainer(
            ctid=int(ct_section["ctid"]),
            name=str(ct_section["name"]),
            status=ContainerStatus(str(ct_section.get("status", "stopped"))),
            created=str(ct_section["created"]) if ct_section.get("created") is not None else None,
            template=str(os_sec.get("template", "debian-12-standard")) if isinstance(os_sec, Mapping) else "debian-12-standard",
            rootfs_gb=int(os_sec.get("rootfs_size_gb", 8)) if isinstance(os_sec, Mapping) else 8,
            memory_mb=int(res_sec.get("memory_mb", 256)) if isinstance(res_sec, Mapping) else 256,
            cores=int(res_sec.get("cores", 1)) if isinstance(res_sec, Mapping) else 1,
            bridge=str(net_first.get("bridge", "lulzbr0")),
            ip_cidr=str(net_first.get("ip", "dhcp")),
            mac=str(net_first.get("mac", "")),
            autostart=bool(opt_sec.get("onboot", False)) if isinstance(opt_sec, Mapping) else False,
            unprivileged=not bool(opt_sec.get("privileged", False)) if isinstance(opt_sec, Mapping) else True,
        )

    def _to_dict(self, container: LXCContainer) -> dict[str, object]:
        return {"container": container.model_dump(mode="json", exclude_none=True)}

    def _read_cached(self, entity_id: int, path: Path) -> LXCContainer | None:
        try:
            st = path.stat()
        except FileNotFoundError:
            self._cache.pop(entity_id, None)
            return None

        cached = self._cache.get(entity_id)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            return cached[2].model_copy(deep=True)

        with open(path, "rb") as f:
            data = tomllib.load(f)
        model = self._to_domain(data)
        self._cache[entity_id] = (st.st_mtime_ns, st.st_size, model.model_copy(deep=True))
        return model

    def get_by_id(self, ctid: int) -> LXCContainer | None:
        if ctid < 0:
            return None
        path = self.config_dir / f"{ctid}.toml"
        with self._lock:
            return self._read_cached(ctid, path)

    def get_all(self) -> list[LXCContainer]:
        with self._lock:
            if not self.config_dir.exists():
                self._cache.clear()
                return []

            containers: list[LXCContainer] = []
            seen_ids: set[int] = set()
            for toml_file in sorted(self.config_dir.glob("*.toml")):
                if not toml_file.stem.isdigit():
                    continue
                ctid = int(toml_file.stem)
                try:
                    ct = self._read_cached(ctid, toml_file)
                    if ct is not None:
                        seen_ids.add(ctid)
                        containers.append(ct)
                except (OSError, tomllib.TOMLDecodeError, ValidationError, ValueError, TypeError, KeyError) as exc:
                    logger.warning("Skipping invalid container config %s: %s", toml_file, exc)

            for stale_id in list(self._cache):
                if stale_id not in seen_ids:
                    self._cache.pop(stale_id, None)

            containers.sort(key=lambda item: item.ctid)
            return containers

    def save(self, container: LXCContainer) -> None:
        path = self.config_dir / f"{container.ctid}.toml"
        with self._lock:
            atomic_write_toml(path, self._to_dict(container))
            st = path.stat()
            self._cache[container.ctid] = (st.st_mtime_ns, st.st_size, container.model_copy(deep=True))

    def delete(self, ctid: int) -> None:
        if ctid < 0:
            return
        path = self.config_dir / f"{ctid}.toml"
        with self._lock:
            self._cache.pop(ctid, None)
            path.unlink(missing_ok=True)
