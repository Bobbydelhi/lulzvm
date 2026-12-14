import asyncio
import os
import shutil
import signal
import time
from pathlib import Path

from app.errors import Conflict, OperationFailed, Unavailable
from app.models import Bios, DiskBus, NICModel, VirtualMachine
from app.runtime import run
from app.runtime.netlink import attach_tap, link_exists
from app.runtime.qmp import QMP

OVMF_CODE = ("/usr/share/OVMF/OVMF_CODE.fd", "/usr/share/OVMF/OVMF_CODE_4M.fd", "/usr/share/edk2/ovmf/OVMF_CODE.fd")
OVMF_VARS = ("/usr/share/OVMF/OVMF_VARS.fd", "/usr/share/OVMF/OVMF_VARS_4M.fd", "/usr/share/edk2/ovmf/OVMF_VARS.fd")
NIC_DRIVER = {NICModel.virtio: "virtio-net-pci", NICModel.e1000: "e1000", NICModel.rtl8139: "rtl8139"}
CLK_TCK = os.sysconf("SC_CLK_TCK")


def _first(paths: tuple[str, ...]) -> Path | None:
    return next((Path(p) for p in paths if Path(p).exists()), None)


def tap_name(vmid: int, index: int) -> str:
    return f"tap{vmid}i{index}"


class QemuRuntime:
    def __init__(self, run_dir: Path, vm_dir: Path, pools):
        self.run_dir, self.vm_dir, self.pools = run_dir, vm_dir, pools
        self._cpu_last: dict[int, tuple[int, float]] = {}

    def _sock(self, kind: str, vmid: int) -> Path:
        return self.run_dir / f"{kind}-{vmid}.sock"

    def vnc_path(self, vmid: int) -> Path:
        return self._sock("vnc", vmid)

    async def vnc_connect(self, vmid: int) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        return await asyncio.open_unix_connection(str(self.vnc_path(vmid)))

    def nvram_path(self, vmid: int) -> Path:
        return self.vm_dir / str(vmid) / "ovmf-vars.fd"

    def _pid(self, vmid: int) -> int | None:
        """PID of the live qemu process owning this VMID, or None (stale pidfile is removed)."""
        pidfile = self.run_dir / f"{vmid}.pid"
        try:
            pid = int(pidfile.read_text().strip())
            cmdline = Path(f"/proc/{pid}/cmdline").read_bytes().decode(errors="replace")
        except (OSError, ValueError):
            pidfile.unlink(missing_ok=True)
            return None
        if "qemu-system" in cmdline and f"qmp-{vmid}.sock" in cmdline:
            return pid
        pidfile.unlink(missing_ok=True)
        return None

    def available(self) -> bool:
        return shutil.which("qemu-system-x86_64") is not None

    def is_running(self, vmid: int) -> bool:
        return self._pid(vmid) is not None

    def running_vmids(self) -> set[int]:
        found = (int(p.stem) for p in self.run_dir.glob("*.pid") if p.stem.isdigit())
        return {v for v in found if self.is_running(v)}

    async def vm_state(self, vmid: int) -> str:
        if not self.is_running(vmid):
            return "stopped"
        try:
            async with QMP(self._sock("qmp", vmid), timeout=1) as qmp:
                status = await qmp.execute("query-status")
            return "paused" if status.get("status") == "paused" else "running"
        except (OperationFailed, OSError, TimeoutError):
            return "running"

    async def info(self) -> dict:
        qemu = shutil.which("qemu-system-x86_64")
        version = ""
        if qemu:
            _, out = await run(qemu, "--version", timeout=5)
            version = out.splitlines()[0] if out else ""
        kvm = os.access("/dev/kvm", os.R_OK | os.W_OK)
        return {"qemu": version, "mode": "kvm" if kvm else "tcg", "kvm": kvm, "available": bool(qemu)}

    def command(self, vm: VirtualMachine) -> list[str]:
        hw, vmid = vm.hardware, vm.vmid
        accel = "kvm" if os.path.exists("/dev/kvm") else "tcg"
        cpu = "max" if accel == "tcg" and hw.cpu_type.value == "host" else hw.cpu_type.value
        vcpus = hw.cores * hw.sockets
        cmd = [
            "qemu-system-x86_64", "-name", f"lulzvm-{vmid}", "-nodefaults", "-no-user-config",
            "-pidfile", str(self.run_dir / f"{vmid}.pid"),
            "-chardev", f"socket,id=charmonitor,path={self._sock('qmp', vmid)},server=on,wait=off",
            "-mon", "chardev=charmonitor,id=monitor,mode=control",
            "-machine", f"{hw.machine.value},accel={accel}", "-cpu", cpu,
            "-smp", f"{vcpus},sockets={hw.sockets},cores={hw.cores},maxcpus={vcpus}",
            "-m", str(hw.memory_mb), "-rtc", "base=utc,driftfix=slew",
            "-D", str(self.vm_dir / str(vmid) / "qemu.log"),
            "-chardev", f"socket,id=charserial0,path={self._sock('serial', vmid)},server=on,wait=off",
            "-device", "isa-serial,chardev=charserial0,id=serial0",
            "-vga", "std", "-k", "en-us",
        ]
        if hw.bios == Bios.ovmf:
            code = _first(OVMF_CODE)
            if code is None:
                raise Unavailable("OVMF firmware is not installed on this host")
            cmd += [
                "-drive", f"if=pflash,unit=0,format=raw,readonly=on,file={code}",
                "-drive", f"if=pflash,unit=1,format=raw,file={self.nvram_path(vmid)}",
            ]
        if vm.options.tablet:
            cmd += ["-device", "usb-ehci,id=ehci", "-device", "usb-tablet,bus=ehci.0"]
        if vm.options.agent:
            cmd += [
                "-device", "virtio-serial-pci",
                "-chardev", f"socket,id=qga0,path={self._sock('qga', vmid)},server=on,wait=off",
                "-device", "virtserialport,chardev=qga0,name=org.qemu.guest_agent.0",
            ]
        buses = {d.bus for d in hw.disks}
        if DiskBus.scsi in buses:
            cmd += ["-device", "virtio-scsi-pci,id=scsihw0"]
        if DiskBus.sata in buses:
            cmd += ["-device", "ahci,id=ahci0"]

        order = vm.boot_order()
        sata_unit = 0
        for disk in hw.disks:
            path = self.pools.path(disk.storage) / disk.file
            drive = f"drive-{disk.id}"
            boot = f"bootindex={order.index(disk.id) + 1}"
            if disk.bus == DiskBus.virtio:
                dev = f"virtio-blk-pci,drive={drive},id={disk.id},{boot}"
            elif disk.bus == DiskBus.scsi:
                dev = f"scsi-hd,bus=scsihw0.0,drive={drive},id={disk.id},{boot}"
            elif disk.bus == DiskBus.sata:
                dev = f"ide-hd,bus=ahci0.{sata_unit},drive={drive},id={disk.id},{boot}"
                sata_unit += 1
            else:
                dev = f"ide-hd,drive={drive},id={disk.id},{boot}"
            cmd += [
                "-drive",
                f"if=none,id={drive},format={disk.format.value},file={path},cache={disk.cache.value},aio={disk.aio.value}",
                "-device", dev,
            ]
        if vm.boot.cdrom:
            iso = self.pools.iso_dir() / vm.boot.cdrom
            cmd += [
                "-drive", f"if=none,id=cd0,media=cdrom,readonly=on,file={iso}",
                "-device", "ide-cd,drive=cd0,bootindex=0",
            ]
        for idx, nic in enumerate(hw.nics):
            cmd += [
                "-netdev", f"tap,id={nic.id},ifname={tap_name(vmid, idx)},script=no,downscript=no",
                "-device", f"{NIC_DRIVER[nic.model]},netdev={nic.id},mac={nic.mac},id={nic.id}-dev",
            ]
        return cmd + ["-vnc", f"unix:{self.vnc_path(vmid)}", "-daemonize"]

    def _check_files(self, vm: VirtualMachine) -> None:
        for disk in vm.hardware.disks:
            if not (self.pools.path(disk.storage) / disk.file).exists():
                raise OperationFailed(f"Disk image {disk.storage}:{disk.file} does not exist")
        if vm.boot.cdrom and not (self.pools.iso_dir() / vm.boot.cdrom).exists():
            raise OperationFailed(f"ISO {vm.boot.cdrom} does not exist")
        for nic in vm.hardware.nics:
            if not link_exists(nic.bridge):
                raise OperationFailed(
                    f"Bridge '{nic.bridge}' does not exist on the host; create it under Network and apply"
                )

    def _cleanup(self, vmid: int) -> None:
        for kind in ("qmp", "serial", "vnc", "qga"):
            self._sock(kind, vmid).unlink(missing_ok=True)
        (self.run_dir / f"{vmid}.pid").unlink(missing_ok=True)
        self._cpu_last.pop(vmid, None)

    async def start(self, vm: VirtualMachine, log) -> None:
        if self.is_running(vm.vmid):
            raise Conflict(f"VM {vm.vmid} is already running")
        self._check_files(vm)
        self.run_dir.mkdir(parents=True, exist_ok=True)
        (self.vm_dir / str(vm.vmid)).mkdir(parents=True, exist_ok=True)
        self._cleanup(vm.vmid)
        if vm.hardware.bios == Bios.ovmf and not self.nvram_path(vm.vmid).exists():
            template = _first(OVMF_VARS)
            if template is None:
                raise Unavailable("OVMF variable store template is not installed on this host")
            shutil.copyfile(template, self.nvram_path(vm.vmid))
        cmd = self.command(vm)
        log("Starting " + " ".join(cmd[:1] + cmd[1:3]))
        rc, out = await run(*cmd, timeout=30)
        if rc != 0:
            raise OperationFailed(f"QEMU failed to start: {out}")
        for _ in range(30):
            if self._sock("qmp", vm.vmid).exists():
                break
            await asyncio.sleep(0.5)
        else:
            await self.stop(vm, log)
            raise OperationFailed("QEMU started but its QMP socket never appeared")
        try:
            for idx, nic in enumerate(vm.hardware.nics):
                log(f"Attaching {tap_name(vm.vmid, idx)} to {nic.bridge}")
                await attach_tap(tap_name(vm.vmid, idx), nic.bridge, nic.vlan)
        except OperationFailed:
            await self.stop(vm, log)
            raise

    async def shutdown(self, vm: VirtualMachine, timeout: int, log) -> None:
        async with QMP(self._sock("qmp", vm.vmid)) as qmp:
            await qmp.execute("system_powerdown")
        log(f"ACPI shutdown sent, waiting up to {timeout}s")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not self.is_running(vm.vmid):
                self._cleanup(vm.vmid)
                return
            await asyncio.sleep(0.5)
        raise OperationFailed(f"Timeout: VM {vm.vmid} did not shut down within {timeout}s")

    async def stop(self, vm: VirtualMachine, log) -> None:
        pid = self._pid(vm.vmid)
        if pid is not None:
            os.kill(pid, signal.SIGKILL)
            log(f"Killed qemu process {pid}")
            for _ in range(20):
                if not self.is_running(vm.vmid):
                    break
                await asyncio.sleep(0.25)
        self._cleanup(vm.vmid)

    async def reboot(self, vm: VirtualMachine, log) -> None:
        async with QMP(self._sock("qmp", vm.vmid)) as qmp:
            await qmp.execute("system_reset")
        log("System reset sent")

    def stats(self, vmid: int) -> dict:
        """cpu is in cores busy (service divides by vCPUs), mem is qemu RSS in bytes."""
        pid = self._pid(vmid)
        if pid is None:
            return {"cpu": 0.0, "mem": 0, "uptime": 0, "pid": None}
        try:
            stat = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
            ticks, start = int(stat[11]) + int(stat[12]), int(stat[19])
            rss = next(
                int(line.split()[1]) * 1024
                for line in Path(f"/proc/{pid}/status").read_text().splitlines()
                if line.startswith("VmRSS:")
            )
        except (OSError, ValueError, StopIteration, IndexError):
            return {"cpu": 0.0, "mem": 0, "uptime": 0, "pid": pid}
        now = time.monotonic()
        last = self._cpu_last.get(vmid)
        self._cpu_last[vmid] = (ticks, now)
        cpu = 0.0
        if last and now > last[1]:
            cpu = (ticks - last[0]) / CLK_TCK / (now - last[1])
        age = float(Path("/proc/uptime").read_text().split()[0]) - start / CLK_TCK
        return {"cpu": cpu, "mem": rss, "uptime": max(0, int(age)), "pid": pid}

    def forget(self, vmid: int) -> None:
        """Drop persistent runtime state of a destroyed VM."""
        shutil.rmtree(self.vm_dir / str(vmid), ignore_errors=True)
