"""In-memory stand-ins for qemu, LXC and `ip`, used with LULZVM_DEV_FAKE=1 and by the tests."""

import asyncio
import math
import random
import struct
import time
from pathlib import Path

from app.errors import OperationFailed
from app.models import BridgeConfig, Container, CreateVMRequest, Disk, Nic

MiB = 1024 * 1024


def _wave(ident: int, scale: float, base: float) -> float:
    t = time.time()
    return max(0.0, base + scale * (math.sin(t / 9 + ident) + 0.4 * math.sin(t / 2.3 + ident * 2)))


class _Latency:
    """Simulated work: a random 1-3 s pause, or an injected failure."""

    def __init__(self, delay: tuple[float, float]):
        self.delay, self.fail_next = delay, None

    async def work(self, log, *lines: str) -> None:
        for line in lines:
            log(line)
            await asyncio.sleep(random.uniform(*self.delay) / max(1, len(lines)))
        if self.fail_next:
            message, self.fail_next = self.fail_next, None
            raise OperationFailed(message)


class FakeRuntime(_Latency):
    def __init__(self, run_dir: Path, delay: tuple[float, float] = (1, 3)):
        super().__init__(delay)
        self.run_dir = run_dir
        self.running: dict[int, float] = {}
        self._vnc: dict[int, asyncio.AbstractServer] = {}
        self._vnc_port: dict[int, int] = {}

    async def vnc_connect(self, vmid: int) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        # A loopback TCP port, not a unix socket, so dev-fake mode also runs on Windows.
        port = self._vnc_port[vmid]
        return await asyncio.open_connection("127.0.0.1", port)

    def available(self) -> bool:
        return True

    def is_running(self, vmid: int) -> bool:
        return vmid in self.running

    def running_vmids(self) -> set[int]:
        return set(self.running)

    async def vm_state(self, vmid: int) -> str:
        return "running" if vmid in self.running else "stopped"

    async def info(self) -> dict:
        return {"qemu": "QEMU emulator version 8.2.0 (lulzvm dev fake)", "mode": "kvm", "kvm": True, "available": True}

    async def mark_running(self, vmid: int, since: float | None = None) -> None:
        self.running[vmid] = since or time.time()
        server = await asyncio.start_server(_rfb_session, host="127.0.0.1", port=0)
        self._vnc[vmid] = server
        self._vnc_port[vmid] = server.sockets[0].getsockname()[1]

    def _mark_stopped(self, vmid: int) -> None:
        self.running.pop(vmid, None)
        self._vnc_port.pop(vmid, None)
        if server := self._vnc.pop(vmid, None):
            server.close()

    async def start(self, vm, log) -> None:
        await self.work(log, "Checking disks", "Attaching network", "Launching qemu (fake)")
        await self.mark_running(vm.vmid)

    async def shutdown(self, vm, timeout, log) -> None:
        await self.work(log, "ACPI shutdown sent", "Waiting for the guest to power off")
        self._mark_stopped(vm.vmid)

    async def stop(self, vm, log) -> None:
        await self.work(log, "Killed qemu process (fake)")
        self._mark_stopped(vm.vmid)

    async def reboot(self, vm, log) -> None:
        await self.work(log, "System reset sent")
        self.running[vm.vmid] = time.time()

    def stats(self, vmid: int) -> dict:
        started = self.running.get(vmid)
        if started is None:
            return {"cpu": 0.0, "mem": 0, "uptime": 0, "pid": None}
        return {
            "cpu": _wave(vmid, 0.12, 0.2), "mem": int(_wave(vmid, 120, 600) * MiB),
            "uptime": int(time.time() - started), "pid": 4000 + vmid,
        }

    def forget(self, vmid: int) -> None:
        pass

    async def close(self) -> None:
        for vmid in list(self.running):
            self._mark_stopped(vmid)


class FakeLxc(_Latency):
    def __init__(self, delay: tuple[float, float] = (1, 3)):
        super().__init__(delay)
        self.state: dict[int, float] = {}

    def available(self) -> bool:
        return True

    async def states(self) -> dict[int, str]:
        return {ctid: "running" for ctid in self.state}

    async def create(self, ct, log) -> None:
        await self.work(log, f"Downloading template {ct.template}", "Extracting rootfs", "Writing configuration")

    async def start(self, ct, log) -> None:
        await self.work(log, "lxc-start (fake)")
        self.state[ct.ctid] = time.time()

    async def shutdown(self, ct, log) -> None:
        await self.work(log, "lxc-stop -t 30 (fake)")
        self.state.pop(ct.ctid, None)

    async def stop(self, ct, log) -> None:
        await self.work(log, "lxc-stop -k (fake)")
        self.state.pop(ct.ctid, None)

    async def reboot(self, ct, log) -> None:
        await self.work(log, "lxc-stop -r (fake)")
        self.state[ct.ctid] = time.time()

    async def destroy(self, ctid, log) -> None:
        await self.work(log, "lxc-destroy (fake)")

    def write_config(self, ct) -> None:
        pass

    def stats(self, ctid: int) -> dict:
        started = self.state.get(ctid)
        if started is None:
            return {"cpu": 0.0, "mem": 0, "uptime": 0}
        return {
            "cpu": _wave(ctid, 0.04, 0.06), "mem": int(_wave(ctid, 30, 90) * MiB),
            "uptime": int(time.time() - started),
        }


class FakeNet:
    """Records `ip` commands and tracks which links exist."""

    def __init__(self):
        self.links: set[str] = set()
        self.history: list[tuple[str, ...]] = []

    def exists(self, name: str) -> bool:
        return name in self.links

    async def run(self, *cmd: str) -> tuple[int, str]:
        self.history.append(cmd)
        if cmd[:3] == ("ip", "link", "add"):
            self.links.add(cmd[4])
        elif cmd[:3] == ("ip", "link", "del"):
            self.links.discard(cmd[3])
        return 0, ""


def _frame(width: int, height: int) -> bytes:
    rows = (bytes([60 + 100 * y // height, 40, 30 + 80 * y // height, 0]) * width for y in range(height))
    return b"".join(rows)


async def _rfb_session(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    """Just enough RFB 3.8 for noVNC to connect and paint a solid gradient."""
    width, height = 800, 600
    pixel_format = struct.pack(">BBBBHHHBBBxxx", 32, 24, 0, 1, 255, 255, 255, 16, 8, 0)
    name = b"lulzvm dev fake"
    try:
        writer.write(b"RFB 003.008\n")
        await reader.readexactly(12)
        writer.write(bytes([1, 1]))
        await reader.readexactly(1)
        writer.write(struct.pack(">I", 0))
        await reader.readexactly(1)
        writer.write(struct.pack(">HH", width, height) + pixel_format + struct.pack(">I", len(name)) + name)
        frame = _frame(width, height)
        while True:
            kind = (await reader.readexactly(1))[0]
            if kind == 0:
                await reader.readexactly(19)
            elif kind == 2:
                count = struct.unpack(">xH", await reader.readexactly(3))[0]
                await reader.readexactly(4 * count)
            elif kind == 3:
                incremental, *_ = struct.unpack(">BHHHH", await reader.readexactly(9))
                if not incremental:
                    writer.write(struct.pack(">BxHHHHHi", 0, 1, 0, 0, width, height, 0) + frame)
                    await writer.drain()
            elif kind == 4:
                await reader.readexactly(7)
            elif kind == 5:
                await reader.readexactly(5)
            elif kind == 6:
                length = struct.unpack(">xxxI", await reader.readexactly(7))[0]
                await reader.readexactly(length)
            else:
                break
    except (asyncio.IncompleteReadError, ConnectionError):
        pass
    finally:
        writer.close()


def dev_router():
    """Dev-only endpoint so UI tests can make the next lifecycle operation fail."""
    from fastapi import Request

    from app.routers import Router

    router = Router(prefix="/api/dev")

    @router.post("/fail-next")
    async def fail_next(request: Request, message: str = "Simulated hypervisor failure") -> dict:
        svc = request.app.state.svc
        svc.runtime.fail_next = svc.lxc.fail_next = message
        return {"fail_next": message}

    return router


def _iso(path: Path) -> None:
    with path.open("wb") as f:
        f.truncate(64 * 1024)
        f.seek(32769)
        f.write(b"CD001")


async def seed(svc) -> None:
    """Populate an empty dev environment: 3 VMs, 2 CTs, 1 pool, 2 ISOs, 1 bridge."""
    if svc.vms.repo.ids() or svc.cts.repo.ids():
        return
    images = svc.storage.path("local")
    images.mkdir(parents=True, exist_ok=True)
    for name in ("debian-12.iso", "ubuntu-24.04.iso"):
        _iso(images / name)
    svc.network.upsert(BridgeConfig(name="lulzbr0", address="10.10.0.1/24", interfaces=["eth0"]))
    svc.fake_net.links.add("lulzbr0")
    await svc.vms.create(CreateVMRequest(
        vmid=100, name="web01", description="Public web frontend", memory_mb=2048, cores=2,
        disks=[Disk(size_gb=20)], cdrom="debian-12.iso", onboot=True,
    ))
    await svc.vms.create(CreateVMRequest(
        vmid=101, name="db01", description="PostgreSQL primary", memory_mb=8192, cores=4, onboot=True,
        disks=[Disk(size_gb=40), Disk(size_gb=100)], nics=[Nic(bridge="lulzbr0", vlan=0), Nic(bridge="lulzbr0")],
    ))
    await svc.vms.create(CreateVMRequest(
        vmid=102, name="win11-test", memory_mb=4096, cores=4, bios="ovmf", machine="q35",
        disks=[Disk(size_gb=60, bus="sata")], ostype="win11", cdrom="ubuntu-24.04.iso",
    ))
    await svc.runtime.mark_running(100, time.time() - 5 * 3600)
    await svc.runtime.mark_running(101, time.time() - 26 * 3600)
    for ctid, name, mem, autostart in ((200, "ct-dns", 512, True), (201, "ct-cache", 1024, False)):
        svc.cts.repo.save(Container(
            ctid=ctid, name=name, template="debian-12-standard", memory_mb=mem, cores=1, rootfs_gb=8,
            autostart=autostart, ip_cidr=f"10.10.0.{ctid - 190}/24", created="2026-01-01T00:00:00+00:00",
        ))
    svc.lxc.state[200] = time.time() - 3 * 3600
