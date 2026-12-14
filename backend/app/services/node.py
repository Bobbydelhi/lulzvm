import os
import platform
import re
import shutil
import time
from pathlib import Path

import psutil

from app import __version__

GiB = 1024**3


def _cpu_model() -> str:
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return platform.processor() or "unknown"


class NodeService:
    def __init__(self, name: str, data_dir: Path, runtime, lxc):
        self.name, self.data_dir, self.runtime, self.lxc = name, data_dir, runtime, lxc
        self._model = _cpu_model()
        self._info: tuple[float, dict] | None = None
        psutil.cpu_percent(None)  # first reading is always 0; prime the counter

    async def hypervisor(self) -> dict:
        if self._info is None or time.monotonic() - self._info[0] > 60:
            self._info = (time.monotonic(), await self.runtime.info())
        return self._info[1]

    async def version(self) -> dict:
        info = await self.hypervisor()
        return {
            "version": __version__, "node": self.name, "qemu": info["qemu"],
            "hypervisor_mode": info["mode"], "kvm_available": info["kvm"],
            "lxc_available": self.lxc.available(),
        }

    async def status(self) -> dict:
        info = await self.hypervisor()
        mem, swap = psutil.virtual_memory(), psutil.swap_memory()
        root = shutil.disk_usage(self.data_dir if self.data_dir.exists() else "/")
        match = re.search(r"version (\S+)", info["qemu"])
        return {
            "node": self.name, "uptime": int(time.time() - psutil.boot_time()),
            "cpu": psutil.cpu_percent(None) / 100,
            "cpuinfo": {"cpus": os.cpu_count() or 1, "model": self._model},
            # os.getloadavg() is Unix-only; Windows (dev-fake only) has no equivalent.
            "loadavg": [round(x, 2) for x in os.getloadavg()] if hasattr(os, "getloadavg") else [0.0, 0.0, 0.0],
            "memory": {"used": mem.total - mem.available, "total": mem.total, "free": mem.available},
            "swap": {"used": swap.used, "total": swap.total},
            "rootfs": {"used": root.used, "total": root.total, "avail": root.free},
            "kversion": platform.release(), "version": __version__,
            "qemu": match.group(1) if match else "", "hypervisor_mode": info["mode"],
        }

    async def legacy_stats(self) -> dict:
        """`/api/nodes` keeps its pre-3.0 shape: GB and percentages."""
        s, info = await self.status(), await self.hypervisor()
        mem, root = s["memory"], s["rootfs"]
        return {
            "hostname": self.name, "cpu_usage": round(s["cpu"] * 100, 1), "cpu_count": s["cpuinfo"]["cpus"],
            "mem_used_gb": round(mem["used"] / GiB, 2), "mem_total_gb": round(mem["total"] / GiB, 2),
            "mem_percent": round(mem["used"] / mem["total"] * 100, 1),
            "disk_used_gb": round(root["used"] / GiB, 2), "disk_total_gb": round(root["total"] / GiB, 2),
            "disk_percent": round(root["used"] / root["total"] * 100, 1),
            "kvm_available": info["kvm"], "hypervisor_mode": info["mode"], "qemu_version": info["qemu"],
            "uptime_seconds": s["uptime"], "load_avg": s["loadavg"], "lulzvm_version": __version__,
        }
