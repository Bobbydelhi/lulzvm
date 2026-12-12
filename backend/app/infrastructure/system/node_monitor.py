"""System monitoring, storage, network, and LXC container management services."""

import asyncio
import fcntl
import logging
import os
import re
import shutil
import socket
import struct
import subprocess
import time
import tomllib
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path

from app.core.guard import resolve_safe_path
from app.domain.models import (
    BridgeConfig,
    ContainerStatus,
    CreateContainerRequest,
    CreateDiskRequest,
    DiskCreatedResponse,
    LXCContainer,
    NetworkConfig,
    NetworkInterfaceModel,
    NodeStatsResponse,
    StoragePoolModel,
)
from app.infrastructure.persistence.toml_repository import atomic_write_toml
from app.ports.repository import IContainerRepository

try:
    import psutil as _psutil
except ImportError:  # pragma: no cover - fallback exercised when psutil is absent
    _psutil = None

logger = logging.getLogger("lulzvm.system")

_SKIP_IFACE_PREFIXES = ("lo", "veth", "tap", "lulzbr", "vmbr", "docker", "br-")
_TEMPLATE_PART_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_SIOCGIFADDR = 0x8915


class ContainerNotFoundError(LookupError):
    """Raised when a requested LXC container does not exist."""


class ContainerConflictError(RuntimeError):
    """Raised on conflicting LXC container state or duplicate ID."""


class ContainerOperationError(RuntimeError):
    """Raised when an LXC hypervisor operation fails."""


def _read_proc_cpu_times() -> tuple[int, int] | None:
    try:
        with open("/proc/stat", "r", encoding="utf-8") as f:
            first_line = f.readline()
    except OSError:
        return None
    parts = first_line.split()
    if len(parts) < 5 or parts[0] != "cpu":
        return None
    try:
        values = [int(x) for x in parts[1:]]
    except ValueError:
        return None
    total = sum(values)
    idle = values[3] + (values[4] if len(values) > 4 else 0)
    return total, idle


def _read_proc_meminfo() -> tuple[float, float, float]:
    mem_total_kb = 0
    mem_avail_kb = 0
    mem_free_kb = 0
    buffers_kb = 0
    cached_kb = 0
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if ":" not in line:
                    continue
                key, rest = line.split(":", 1)
                num_str = rest.strip().split()[0]
                val = int(num_str)
                if key == "MemTotal":
                    mem_total_kb = val
                elif key == "MemAvailable":
                    mem_avail_kb = val
                elif key == "MemFree":
                    mem_free_kb = val
                elif key == "Buffers":
                    buffers_kb = val
                elif key == "Cached":
                    cached_kb = val
    except (OSError, ValueError, IndexError):
        return 0.0, 0.0, 0.0

    if mem_total_kb <= 0:
        return 0.0, 0.0, 0.0
    if mem_avail_kb <= 0:
        mem_avail_kb = mem_free_kb + buffers_kb + cached_kb

    total_bytes = mem_total_kb * 1024
    used_bytes = max(0, (mem_total_kb - mem_avail_kb) * 1024)
    total_gb = round(total_bytes / (1024**3), 2)
    used_gb = round(used_bytes / (1024**3), 2)
    percent = round((used_bytes / total_bytes) * 100.0, 1)
    return used_gb, total_gb, percent


def _read_proc_uptime() -> int:
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as f:
            raw = f.read().strip().split()[0]
        return int(float(raw))
    except (OSError, ValueError, IndexError):
        return 0


def _get_iface_ipv4(iface_name: str) -> str:
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            packed = struct.pack("256s", iface_name[:15].encode("utf-8"))
            res = fcntl.ioctl(sock.fileno(), _SIOCGIFADDR, packed)
            return socket.inet_ntoa(res[20:24])
        finally:
            sock.close()
    except OSError:
        return ""


class NodeMonitor:
    def __init__(
        self,
        data_dir: str | Path = "/var/lib/lulzvm",
        strict_hypervisor: bool = False,
        cache_ttl: float = 2.0,
    ):
        self.data_dir = Path(data_dir)
        self.strict_hypervisor = strict_hypervisor
        self._cache_ttl = cache_ttl
        self._cached_stats: NodeStatsResponse | None = None
        self._cache_ts: float = 0.0
        self._qemu_version_cache: str | None = None
        self._lock = asyncio.Lock()

        if _psutil is not None:
            _psutil.cpu_percent(interval=None)
        self._prev_cpu_sample = _read_proc_cpu_times()

    def _sample_cpu_percent(self) -> float:
        if _psutil is not None:
            return round(float(_psutil.cpu_percent(interval=None)), 1)

        current = _read_proc_cpu_times()
        if current is None or self._prev_cpu_sample is None:
            self._prev_cpu_sample = current
            return 0.0

        prev_total, prev_idle = self._prev_cpu_sample
        cur_total, cur_idle = current
        self._prev_cpu_sample = current

        delta_total = cur_total - prev_total
        delta_idle = cur_idle - prev_idle
        if delta_total <= 0:
            return 0.0
        usage = ((delta_total - delta_idle) / delta_total) * 100.0
        return round(max(0.0, min(100.0, usage)), 1)

    async def _detect_qemu_version(self, qemu_bin: str | None) -> str:
        if self._qemu_version_cache is not None:
            return self._qemu_version_cache

        if qemu_bin is None:
            self._qemu_version_cache = "simulated (qemu-system-x86_64 not installed)"
            return self._qemu_version_cache

        try:
            proc = await asyncio.create_subprocess_exec(
                qemu_bin,
                "--version",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=2.0)
            first_line = stdout.decode(errors="replace").splitlines()[0].strip() if stdout else ""
            self._qemu_version_cache = first_line or "qemu-system-x86_64 (unknown version)"
        except (OSError, TimeoutError, ValueError):
            self._qemu_version_cache = "qemu-system-x86_64 (version unavailable)"
        return self._qemu_version_cache

    async def get_stats(self) -> NodeStatsResponse:
        async with self._lock:
            now = time.monotonic()
            if self._cached_stats is not None and (now - self._cache_ts) < self._cache_ttl:
                return self._cached_stats

            cpu_usage = self._sample_cpu_percent()
            cpu_count = os.cpu_count() or 1

            if _psutil is not None:
                vm = _psutil.virtual_memory()
                mem_total_gb = round(vm.total / (1024**3), 2)
                mem_used_gb = round(vm.used / (1024**3), 2)
                mem_percent = round(float(vm.percent), 1)
            else:
                mem_used_gb, mem_total_gb, mem_percent = _read_proc_meminfo()

            disk_target = self.data_dir if self.data_dir.exists() else Path("/")
            try:
                usage = shutil.disk_usage(disk_target)
                disk_total_gb = round(usage.total / (1024**3), 2)
                disk_used_gb = round(usage.used / (1024**3), 2)
                disk_percent = round((usage.used / usage.total) * 100.0, 1) if usage.total > 0 else 0.0
            except OSError:
                disk_total_gb, disk_used_gb, disk_percent = 0.0, 0.0, 0.0

            kvm_available = os.path.exists("/dev/kvm") and os.access("/dev/kvm", os.R_OK | os.W_OK)
            qemu_bin = shutil.which("qemu-system-x86_64")
            if kvm_available:
                hypervisor_mode = "kvm"
            elif qemu_bin is not None:
                hypervisor_mode = "tcg"
            else:
                hypervisor_mode = "dev-simulated"

            qemu_version = await self._detect_qemu_version(qemu_bin)

            uptime_seconds = _read_proc_uptime()
            if uptime_seconds == 0 and _psutil is not None:
                uptime_seconds = max(0, int(time.time() - _psutil.boot_time()))

            try:
                load_avg = [round(val, 2) for val in os.getloadavg()]
            except OSError:
                load_avg = [0.0, 0.0, 0.0]

            stats = NodeStatsResponse(
                hostname=socket.gethostname(),
                cpu_usage=cpu_usage,
                cpu_count=cpu_count,
                mem_used_gb=mem_used_gb,
                mem_total_gb=mem_total_gb,
                mem_percent=mem_percent,
                disk_used_gb=disk_used_gb,
                disk_total_gb=disk_total_gb,
                disk_percent=disk_percent,
                kvm_available=kvm_available,
                hypervisor_mode=hypervisor_mode,
                qemu_version=qemu_version,
                uptime_seconds=uptime_seconds,
                load_avg=load_avg,
                lulzvm_version="2.0.0",
            )
            self._cached_stats = stats
            self._cache_ts = time.monotonic()
            return stats


class StorageService:
    def __init__(
        self,
        config_dir: str | Path = "/etc/lulzvm",
        images_dir: str | Path = "/var/lib/lulzvm/images",
        strict_hypervisor: bool = False,
    ):
        self.config_dir = Path(config_dir)
        self.images_dir = Path(images_dir)
        self.config_path = self.config_dir / "storage.toml"
        self.strict_hypervisor = strict_hypervisor

        for directory in (self.config_dir, self.images_dir):
            try:
                directory.mkdir(parents=True, exist_ok=True)
            except PermissionError:
                logger.warning("Cannot pre-create storage directory %s", directory)

    def _default_pool(self) -> StoragePoolModel:
        return StoragePoolModel(
            id="local",
            name="Local Directory",
            type="dir",
            path=str(self.images_dir),
            enabled=True,
        )

    def _enrich_pool_stats(self, pool: StoragePoolModel) -> StoragePoolModel:
        if pool.type == "dir" and pool.enabled and pool.path:
            target = Path(pool.path)
            stat_path = target if target.exists() else target.parent
            if stat_path.exists():
                try:
                    usage = shutil.disk_usage(stat_path)
                    pool.total_gb = round(usage.total / (1024**3), 2)
                    pool.used_gb = round(usage.used / (1024**3), 2)
                    pool.free_gb = round(usage.free / (1024**3), 2)
                except OSError as exc:
                    logger.warning("Failed to get disk stats for pool %s: %s", pool.id, exc)
        return pool

    def list_pools(self) -> list[StoragePoolModel]:
        if not self.config_path.exists():
            default_pool = self._default_pool()
            try:
                atomic_write_toml(
                    self.config_path,
                    {
                        "pools": [
                            default_pool.model_dump(
                                mode="json",
                                exclude={"total_gb", "used_gb", "free_gb", "zfs_used", "zfs_available"},
                                exclude_none=True,
                            )
                        ]
                    },
                )
            except OSError as exc:
                logger.warning("Could not write default storage.toml: %s", exc)
            return [self._enrich_pool_stats(default_pool)]

        with open(self.config_path, "rb") as f:
            data = tomllib.load(f)

        raw_pools = data.get("pools", [])
        pools: list[StoragePoolModel] = []
        if isinstance(raw_pools, list):
            for entry in raw_pools:
                if isinstance(entry, Mapping):
                    pool = StoragePoolModel.model_validate(dict(entry))
                    pools.append(self._enrich_pool_stats(pool))
        return pools

    def save_pools(self, pools: list[StoragePoolModel]) -> list[StoragePoolModel]:
        serialized = [
            pool.model_dump(
                mode="json",
                exclude={"total_gb", "used_gb", "free_gb", "zfs_used", "zfs_available"},
                exclude_none=True,
            )
            for pool in pools
        ]
        atomic_write_toml(self.config_path, {"pools": serialized})
        return self.list_pools()

    def get_pool(self, pool_id: str) -> StoragePoolModel:
        for pool in self.list_pools():
            if pool.id == pool_id:
                return pool
        raise KeyError(f"Storage pool '{pool_id}' not found")

    def get_images_dir(self) -> Path:
        try:
            local_pool = self.get_pool("local")
            if local_pool.path:
                img_dir = Path(local_pool.path)
                img_dir.mkdir(parents=True, exist_ok=True)
                return img_dir
        except KeyError:
            pass
        self.images_dir.mkdir(parents=True, exist_ok=True)
        return self.images_dir

    def list_isos(self) -> list[str]:
        img_dir = self.get_images_dir()
        if not img_dir.exists():
            return []
        return sorted(
            entry.name
            for entry in img_dir.iterdir()
            if entry.is_file() and entry.suffix.lower() == ".iso"
        )

    async def create_disk(self, req: CreateDiskRequest) -> DiskCreatedResponse:
        pool = self.get_pool(req.pool_id)
        if pool.type != "dir":
            raise ValueError(f"Unsupported storage pool type for local creation: {pool.type}")

        pool_dir = Path(pool.path or self.images_dir)
        pool_dir.mkdir(parents=True, exist_ok=True)
        disk_path = resolve_safe_path(pool_dir, req.filename)
        fmt = req.fmt.value

        qemu_img = shutil.which("qemu-img")
        if qemu_img is not None:
            if fmt == "qcow2":
                cmd = [
                    qemu_img,
                    "create",
                    "-f",
                    "qcow2",
                    "-o",
                    "cluster_size=2M",
                    str(disk_path),
                    f"{req.size_gb}G",
                ]
            else:
                cmd = [qemu_img, "create", "-f", "raw", str(disk_path), f"{req.size_gb}G"]

            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            _, stderr = await proc.communicate()
            if proc.returncode != 0:
                raise RuntimeError(f"qemu-img create failed: {stderr.decode(errors='replace').strip()}")
            os.chmod(disk_path, 0o600)
        else:
            if self.strict_hypervisor:
                raise RuntimeError("qemu-img binary not found while strict_hypervisor is enabled")
            size_bytes = req.size_gb * 1024 * 1024 * 1024
            fd = os.open(disk_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.ftruncate(fd, size_bytes)
            finally:
                os.close(fd)
            os.chmod(disk_path, 0o600)

        return DiskCreatedResponse(
            pool_id=req.pool_id,
            filename=req.filename,
            path=str(disk_path),
            status="created",
            format=fmt,
            size_gb=req.size_gb,
        )

    def delete_disk(self, pool_id: str, filename: str) -> None:
        pool = self.get_pool(pool_id)
        pool_dir = Path(pool.path or self.images_dir)
        target = resolve_safe_path(pool_dir, filename)
        if target.is_dir():
            raise ValueError("Cannot delete a directory")
        target.unlink(missing_ok=True)


class NetworkService:
    def __init__(self, config_dir: str | Path = "/etc/lulzvm"):
        self.config_dir = Path(config_dir)
        self.config_path = self.config_dir / "network.toml"
        try:
            self.config_dir.mkdir(parents=True, exist_ok=True)
        except PermissionError:
            logger.warning("Cannot pre-create network config directory %s", self.config_dir)

    def list_interfaces(self) -> list[NetworkInterfaceModel]:
        if _psutil is not None:
            stats = _psutil.net_if_stats()
            addrs = _psutil.net_if_addrs()
            result: list[NetworkInterfaceModel] = []
            for name, stat in sorted(stats.items()):
                if name == "lo" or name.startswith(_SKIP_IFACE_PREFIXES):
                    continue
                ip = ""
                mac: str | None = None
                for addr in addrs.get(name, []):
                    if addr.family == socket.AF_INET:
                        ip = addr.address
                    elif getattr(addr.family, "name", "") == "AF_PACKET":
                        mac = addr.address
                result.append(
                    NetworkInterfaceModel(
                        name=name,
                        isup=bool(stat.isup),
                        speed=max(0, int(stat.speed)),
                        ip=ip,
                        mac=mac,
                    )
                )
            return result

        sys_net = Path("/sys/class/net")
        if not sys_net.exists():
            return []

        interfaces: list[NetworkInterfaceModel] = []
        for entry in sorted(sys_net.iterdir(), key=lambda p: p.name):
            name = entry.name
            if name == "lo" or name.startswith(_SKIP_IFACE_PREFIXES):
                continue
            try:
                operstate = (entry / "operstate").read_text(encoding="utf-8").strip()
            except OSError:
                operstate = "down"
            try:
                speed_raw = int((entry / "speed").read_text(encoding="utf-8").strip())
                speed = max(0, speed_raw)
            except (OSError, ValueError):
                speed = 0
            try:
                mac = (entry / "address").read_text(encoding="utf-8").strip() or None
            except OSError:
                mac = None

            interfaces.append(
                NetworkInterfaceModel(
                    name=name,
                    isup=operstate == "up",
                    speed=speed,
                    ip=_get_iface_ipv4(name),
                    mac=mac,
                )
            )
        return interfaces

    def list_bridges(self) -> list[BridgeConfig]:
        if not self.config_path.exists():
            return []
        with open(self.config_path, "rb") as f:
            data = tomllib.load(f)
        raw_bridges = data.get("bridges", [])
        bridges: list[BridgeConfig] = []
        if isinstance(raw_bridges, list):
            for entry in raw_bridges:
                if isinstance(entry, Mapping):
                    bridges.append(BridgeConfig.model_validate(dict(entry)))
        return bridges

    def save_bridges(self, config: NetworkConfig | list[BridgeConfig]) -> list[BridgeConfig]:
        bridges = config.bridges if isinstance(config, NetworkConfig) else list(config)
        serialized = [bridge.model_dump(mode="json", exclude_none=True) for bridge in bridges]
        atomic_write_toml(self.config_path, {"bridges": serialized})
        return bridges

    def delete_bridge(self, name: str) -> None:
        bridges = self.list_bridges()
        remaining = [bridge for bridge in bridges if bridge.name != name]
        if len(remaining) == len(bridges):
            raise KeyError(f"Bridge '{name}' not found")
        self.save_bridges(NetworkConfig(bridges=remaining))

    async def _run_net_cmd(self, cmd: list[str]) -> tuple[int, str, str]:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await proc.communicate()
        return (
            proc.returncode or 0,
            stdout.decode(errors="replace").strip(),
            stderr.decode(errors="replace").strip(),
        )

    async def apply_bridges(self) -> None:
        bridges = self.list_bridges()
        ip_bin = shutil.which("ip")
        sysctl_bin = shutil.which("sysctl")
        if ip_bin is None:
            logger.warning("iproute2 'ip' command not found; skipping kernel bridge application")
            return

        for bridge in bridges:
            if not bridge.autostart:
                continue

            rc, _, _ = await self._run_net_cmd([ip_bin, "link", "show", bridge.name])
            if rc != 0:
                add_rc, _, add_err = await self._run_net_cmd(
                    [ip_bin, "link", "add", "name", bridge.name, "type", "bridge"]
                )
                if add_rc != 0:
                    logger.warning("Could not create bridge %s: %s", bridge.name, add_err)
                    continue

            await self._run_net_cmd([ip_bin, "link", "set", bridge.name, "up"])

            for iface in bridge.interfaces:
                await self._run_net_cmd([ip_bin, "link", "set", iface, "master", bridge.name])
                await self._run_net_cmd([ip_bin, "link", "set", iface, "up"])

            if bridge.address:
                await self._run_net_cmd([ip_bin, "addr", "replace", bridge.address, "dev", bridge.name])

            if sysctl_bin is not None:
                await self._run_net_cmd([sysctl_bin, "-w", f"net.ipv4.conf.{bridge.name}.forwarding=1"])


class ContainerService:
    def __init__(
        self,
        repository: IContainerRepository,
        lxc_dir: str | Path = "/var/lib/lxc",
        strict_hypervisor: bool = False,
    ):
        self.repository = repository
        self.lxc_dir = Path(lxc_dir)
        self.strict_hypervisor = strict_hypervisor
        self._locks: dict[int, asyncio.Lock] = {}
        try:
            self.lxc_dir.mkdir(parents=True, exist_ok=True)
        except PermissionError:
            logger.warning("Cannot pre-create LXC directory %s", self.lxc_dir)

    def _get_lock(self, ctid: int) -> asyncio.Lock:
        lock = self._locks.get(ctid)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[ctid] = lock
        return lock

    def _query_lxc_status(self, ctid: int) -> ContainerStatus | None:
        lxc_info = shutil.which("lxc-info")
        if lxc_info is None:
            return None
        try:
            res = subprocess.run(
                [lxc_info, "-n", str(ctid), "-s"],
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            out = res.stdout.upper()
            if "RUNNING" in out:
                return ContainerStatus.RUNNING
            if "FROZEN" in out:
                return ContainerStatus.FROZEN
            if "STOPPED" in out:
                return ContainerStatus.STOPPED
        except (OSError, subprocess.SubprocessError, ValueError):
            return None
        return None

    def _generate_lxc_config(self, ct: LXCContainer, ct_dir: Path) -> str:
        lines = [
            f"lxc.uts.name = {ct.name}",
            f"lxc.rootfs.path = dir:{ct_dir / 'rootfs'}",
            "lxc.include = /usr/share/lxc/config/common.conf",
        ]
        if ct.unprivileged:
            lines.extend(
                [
                    "lxc.include = /usr/share/lxc/config/userns.conf",
                    "lxc.idmap = u 0 100000 65536",
                    "lxc.idmap = g 0 100000 65536",
                ]
            )

        mem_bytes = ct.memory_mb * 1024 * 1024
        lines.extend(
            [
                f"lxc.cgroup2.memory.max = {mem_bytes}",
                f"lxc.cgroup2.memory.swap.max = {mem_bytes}",
                f"lxc.cgroup2.cpuset.cpus = 0-{ct.cores - 1}",
                "lxc.net.0.type = veth",
                f"lxc.net.0.link = {ct.bridge}",
                "lxc.net.0.flags = up",
                f"lxc.net.0.hwaddr = {ct.mac}",
                "lxc.net.0.name = eth0",
            ]
        )
        if ct.ip_cidr.lower() != "dhcp":
            lines.append(f"lxc.net.0.ipv4.address = {ct.ip_cidr}")
        if ct.autostart:
            lines.append("lxc.start.auto = 1")
        return "\n".join(lines) + "\n"

    def _write_lxc_config(self, ct: LXCContainer) -> None:
        ct_dir = resolve_safe_path(self.lxc_dir, str(ct.ctid))
        (ct_dir / "rootfs").mkdir(parents=True, exist_ok=True)
        cfg_path = ct_dir / "config"
        cfg_content = self._generate_lxc_config(ct, ct_dir)
        fd = os.open(cfg_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, cfg_content.encode("utf-8"))
        finally:
            os.close(fd)
        os.chmod(cfg_path, 0o600)

    def get_all(self) -> list[LXCContainer]:
        containers = self.repository.get_all()
        for ct in containers:
            live_status = self._query_lxc_status(ct.ctid)
            if live_status is not None:
                ct.status = live_status
        return containers

    def get_by_id(self, ctid: int) -> LXCContainer | None:
        ct = self.repository.get_by_id(ctid)
        if ct is None:
            return None
        live_status = self._query_lxc_status(ct.ctid)
        if live_status is not None:
            ct.status = live_status
        return ct

    async def create(self, req: CreateContainerRequest | LXCContainer) -> LXCContainer:
        ct = req.to_domain() if isinstance(req, CreateContainerRequest) else req.model_copy(deep=True)
        async with self._get_lock(ct.ctid):
            if self.repository.get_by_id(ct.ctid) is not None:
                raise ContainerConflictError(f"Container {ct.ctid} already exists.")

            ct.created = datetime.now(UTC).isoformat()
            ct.status = ContainerStatus.STOPPED

            lxc_create = shutil.which("lxc-create")
            if lxc_create is not None:
                parts = ct.template.split("-", 2)
                dist = parts[0] if len(parts) >= 1 and _TEMPLATE_PART_RE.fullmatch(parts[0]) else "debian"
                release = parts[1] if len(parts) >= 2 and _TEMPLATE_PART_RE.fullmatch(parts[1]) else "bookworm"
                arch = "amd64"
                proc = await asyncio.create_subprocess_exec(
                    lxc_create,
                    "-n",
                    str(ct.ctid),
                    "-t",
                    "download",
                    "--",
                    "-d",
                    dist,
                    "-r",
                    release,
                    "-a",
                    arch,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                _, stderr = await proc.communicate()
                if proc.returncode != 0:
                    raise ContainerOperationError(
                        f"lxc-create failed for CT {ct.ctid}: {stderr.decode(errors='replace').strip()}"
                    )
            elif self.strict_hypervisor:
                raise ContainerOperationError("LXC binaries are not installed while strict_hypervisor is enabled")

            self._write_lxc_config(ct)
            self.repository.save(ct)
            return ct

    async def start(self, ctid: int) -> LXCContainer:
        async with self._get_lock(ctid):
            ct = self.repository.get_by_id(ctid)
            if ct is None:
                raise ContainerNotFoundError(f"Container {ctid} not found.")

            live_status = self._query_lxc_status(ctid)
            current_status = live_status if live_status is not None else ct.status
            if current_status == ContainerStatus.RUNNING:
                raise ContainerConflictError(f"Container {ctid} is already running.")

            self._write_lxc_config(ct)
            lxc_start = shutil.which("lxc-start")
            if lxc_start is not None:
                proc = await asyncio.create_subprocess_exec(
                    lxc_start,
                    "-n",
                    str(ctid),
                    "-d",
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                _, stderr = await proc.communicate()
                if proc.returncode != 0:
                    raise ContainerOperationError(
                        f"lxc-start failed for CT {ctid}: {stderr.decode(errors='replace').strip()}"
                    )
            elif self.strict_hypervisor:
                raise ContainerOperationError("LXC binaries are not installed while strict_hypervisor is enabled")

            ct.status = ContainerStatus.RUNNING
            self.repository.save(ct)
            return ct

    async def stop(self, ctid: int) -> LXCContainer:
        async with self._get_lock(ctid):
            ct = self.repository.get_by_id(ctid)
            if ct is None:
                raise ContainerNotFoundError(f"Container {ctid} not found.")

            live_status = self._query_lxc_status(ctid)
            current_status = live_status if live_status is not None else ct.status
            if current_status != ContainerStatus.RUNNING:
                raise ContainerConflictError(f"Container {ctid} is not running.")

            lxc_stop = shutil.which("lxc-stop")
            if lxc_stop is not None:
                proc = await asyncio.create_subprocess_exec(
                    lxc_stop,
                    "-n",
                    str(ctid),
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                _, stderr = await proc.communicate()
                if proc.returncode != 0:
                    raise ContainerOperationError(
                        f"lxc-stop failed for CT {ctid}: {stderr.decode(errors='replace').strip()}"
                    )
            elif self.strict_hypervisor:
                raise ContainerOperationError("LXC binaries are not installed while strict_hypervisor is enabled")

            ct.status = ContainerStatus.STOPPED
            self.repository.save(ct)
            return ct

    async def delete(self, ctid: int) -> None:
        async with self._get_lock(ctid):
            ct = self.repository.get_by_id(ctid)
            if ct is None:
                raise ContainerNotFoundError(f"Container {ctid} not found.")

            live_status = self._query_lxc_status(ctid)
            current_status = live_status if live_status is not None else ct.status
            if current_status == ContainerStatus.RUNNING:
                raise ContainerConflictError(f"Cannot delete running container {ctid}. Stop it first.")

            lxc_destroy = shutil.which("lxc-destroy")
            if lxc_destroy is not None:
                proc = await asyncio.create_subprocess_exec(
                    lxc_destroy,
                    "-n",
                    str(ctid),
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                _, stderr = await proc.communicate()
                if proc.returncode != 0:
                    raise ContainerOperationError(
                        f"lxc-destroy failed for CT {ctid}: {stderr.decode(errors='replace').strip()}"
                    )
            elif self.strict_hypervisor:
                raise ContainerOperationError("LXC binaries are not installed while strict_hypervisor is enabled")
            else:
                ct_dir = resolve_safe_path(self.lxc_dir, str(ctid))
                shutil.rmtree(ct_dir, ignore_errors=True)

            self.repository.delete(ctid)
