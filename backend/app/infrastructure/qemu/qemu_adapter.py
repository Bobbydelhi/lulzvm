"""QEMU hypervisor adapter implementing IHypervisor."""

import asyncio
import logging
import os
import shutil
import signal
from pathlib import Path

from app.core.guard import resolve_safe_path
from app.domain.models import BiosType, DiskBus, NICModel, VirtualMachine
from app.infrastructure.qemu.qmp_client import QMPClient, QMPError
from app.ports.hypervisor import IHypervisor

logger = logging.getLogger("lulzvm.qemu")

_OVMF_CODE_CANDIDATES = (
    Path("/usr/share/OVMF/OVMF_CODE.fd"),
    Path("/usr/share/OVMF/OVMF_CODE_4M.fd"),
    Path("/usr/share/edk2/ovmf/OVMF_CODE.fd"),
)
_OVMF_VARS_CANDIDATES = (
    Path("/usr/share/OVMF/OVMF_VARS.fd"),
    Path("/usr/share/OVMF/OVMF_VARS_4M.fd"),
    Path("/usr/share/edk2/ovmf/OVMF_VARS.fd"),
)


class QemuAdapter(IHypervisor):
    def __init__(
        self,
        run_dir: str | Path = "/run/lulzvm",
        log_dir: str | Path = "/var/log/lulzvm/vms",
        images_dir: str | Path = "/var/lib/lulzvm/images",
    ):
        self.run_dir = Path(run_dir)
        self.log_dir = Path(log_dir)
        self.images_dir = Path(images_dir)
        self._locks: dict[int, asyncio.Lock] = {}

        for directory in (self.run_dir, self.log_dir, self.images_dir):
            try:
                directory.mkdir(parents=True, exist_ok=True)
            except PermissionError:
                logger.warning("Cannot pre-create directory %s", directory)

    def _get_lock(self, vmid: int) -> asyncio.Lock:
        lock = self._locks.get(vmid)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[vmid] = lock
        return lock

    def _get_pid_file(self, vmid: int) -> Path:
        return self.run_dir / f"{vmid}.pid"

    def _get_qmp_socket(self, vmid: int) -> Path:
        return self.run_dir / f"qmp-{vmid}.sock"

    def _get_serial_socket(self, vmid: int) -> Path:
        return self.run_dir / f"serial-{vmid}.sock"

    def _resolve_image_file(self, untrusted_path: str) -> Path:
        candidate = Path(untrusted_path)
        if candidate.is_absolute():
            base_resolved = self.images_dir.resolve()
            resolved_candidate = candidate.resolve()
            if resolved_candidate.is_relative_to(base_resolved):
                rel = resolved_candidate.relative_to(base_resolved)
                rel_str = str(rel)
                if rel_str in ("", "."):
                    raise ValueError(f"Invalid image file path: {untrusted_path!r}")
                return resolve_safe_path(self.images_dir, rel_str)
        return resolve_safe_path(self.images_dir, untrusted_path)

    def _verify_qemu_pid(self, pid: int, vmid: int) -> bool:
        """Verify PID belongs to a live QEMU process for this VMID before signaling."""
        if pid <= 0:
            return False

        try:
            os.kill(pid, 0)
        except (ProcessLookupError, OSError):
            return False

        cmdline_path = Path(f"/proc/{pid}/cmdline")
        try:
            with open(cmdline_path, "rb") as f:
                raw_cmdline = f.read()
        except OSError:
            return False

        if not raw_cmdline:
            return False

        args = [arg for arg in raw_cmdline.decode("utf-8", errors="replace").split("\x00") if arg]
        if not args:
            return False

        joined = " ".join(args)
        is_qemu = "qemu-system" in Path(args[0]).name or "qemu-system" in joined
        owns_vm = f"qmp-{vmid}.sock" in joined or f"{vmid}.pid" in joined
        return is_qemu and owns_vm

    def is_running(self, vmid: int) -> bool:
        pid_file = self._get_pid_file(vmid)
        if not pid_file.exists():
            return False

        try:
            pid = int(pid_file.read_text(encoding="utf-8").strip())
        except (ValueError, OSError):
            pid_file.unlink(missing_ok=True)
            return False

        if self._verify_qemu_pid(pid, vmid):
            return True

        pid_file.unlink(missing_ok=True)
        return False

    def get_running_vmids(self) -> set[int]:
        running: set[int] = set()
        if not self.run_dir.exists():
            return running

        for pid_file in self.run_dir.glob("*.pid"):
            if not pid_file.stem.isdigit():
                continue
            vmid = int(pid_file.stem)
            if self.is_running(vmid):
                running.add(vmid)
        return running

    def _select_ovmf_paths(self, vmid: int) -> tuple[str, str]:
        ovmf_code = next((p for p in _OVMF_CODE_CANDIDATES if p.exists()), _OVMF_CODE_CANDIDATES[0])
        ovmf_vars_dest = self.run_dir / f"ovmf-vars-{vmid}.fd"
        if not ovmf_vars_dest.exists():
            ovmf_vars_src = next((p for p in _OVMF_VARS_CANDIDATES if p.exists()), None)
            if ovmf_vars_src is not None:
                self.run_dir.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ovmf_vars_src, ovmf_vars_dest)
        return str(ovmf_code), str(ovmf_vars_dest)

    def _build_cmd(self, vm: VirtualMachine, verify_files: bool = False) -> list[str]:
        hw = vm.hardware
        opt = vm.options
        vmid = vm.vmid

        qmp_sock = str(self._get_qmp_socket(vmid))
        serial_sock = str(self._get_serial_socket(vmid))
        pid_file = str(self._get_pid_file(vmid))
        log_file = str(self.log_dir / f"{vmid}.log")

        accel = "kvm" if os.path.exists("/dev/kvm") else "tcg"
        cpu_type = hw.cpu_type.value
        if accel == "tcg" and cpu_type == "host":
            cpu_type = "max"

        vcpus = hw.cores * hw.sockets
        cmd: list[str] = [
            "qemu-system-x86_64",
            "-name",
            f"lulzvm-{vmid}",
            "-nodefaults",
            "-no-user-config",
            "-pidfile",
            pid_file,
            "-chardev",
            f"socket,id=charmonitor,path={qmp_sock},server=on,wait=off",
            "-mon",
            "chardev=charmonitor,id=monitor,mode=control",
            "-machine",
            f"{hw.machine.value},accel={accel}",
            "-cpu",
            cpu_type,
            "-smp",
            f"{vcpus},sockets={hw.sockets},cores={hw.cores},maxcpus={vcpus}",
            "-m",
            str(hw.memory_mb),
            "-rtc",
            "base=utc,driftfix=slew",
            "-D",
            log_file,
            "-chardev",
            f"socket,id=charserial0,path={serial_sock},server=on,wait=off",
            "-device",
            "isa-serial,chardev=charserial0,id=serial0",
        ]

        if hw.bios == BiosType.OVMF:
            ovmf_code, ovmf_vars = self._select_ovmf_paths(vmid)
            if verify_files and not Path(ovmf_code).exists():
                raise FileNotFoundError(f"OVMF firmware not found: {ovmf_code}")
            cmd += [
                "-drive",
                f"if=pflash,unit=0,format=raw,readonly=on,file={ovmf_code}",
                "-drive",
                f"if=pflash,unit=1,format=raw,file={ovmf_vars}",
            ]

        cmd += ["-vga", "std", "-k", "en-us"]
        if opt.tablet:
            cmd += ["-device", "usb-ehci,id=ehci", "-device", "usb-tablet,bus=ehci.0"]

        has_scsi = any(d.bus in (DiskBus.SCSI, DiskBus.VIRTIO_SCSI) for d in hw.disks)
        if has_scsi:
            cmd += ["-device", "virtio-scsi-pci,id=scsihw0,num_queues=4"]

        has_sata = any(d.bus == DiskBus.SATA for d in hw.disks)
        if has_sata:
            cmd += ["-device", "ahci,id=ahci0"]

        for idx, disk in enumerate(hw.disks):
            disk_path = self._resolve_image_file(disk.file)
            if verify_files and not disk_path.exists():
                raise FileNotFoundError(f"Virtual disk not found: {disk_path}")

            disk_fmt = "qcow2" if disk.file.lower().endswith(".qcow2") else "raw"
            drive_id = f"drive-{disk.id}"
            bootindex = idx + 1
            if disk.bus == DiskBus.VIRTIO:
                device_spec = f"virtio-blk-pci,drive={drive_id},id={disk.id},bootindex={bootindex}"
            elif disk.bus in (DiskBus.SCSI, DiskBus.VIRTIO_SCSI):
                device_spec = f"scsi-hd,bus=scsihw0.0,drive={drive_id},id={disk.id},bootindex={bootindex}"
            elif disk.bus == DiskBus.SATA:
                device_spec = f"ide-hd,bus=ahci0.{idx},drive={drive_id},id={disk.id},bootindex={bootindex}"
            else:
                device_spec = f"ide-hd,drive={drive_id},id={disk.id},bootindex={bootindex}"

            cmd += [
                "-drive",
                f"if=none,id={drive_id},format={disk_fmt},file={disk_path},cache={disk.cache.value},aio={disk.aio.value}",
                "-device",
                device_spec,
            ]

        if vm.boot.cdrom:
            cdrom_path = self._resolve_image_file(vm.boot.cdrom)
            if verify_files and not cdrom_path.exists():
                raise FileNotFoundError(f"CDROM ISO not found: {cdrom_path}")
            cmd += ["-cdrom", str(cdrom_path), "-boot", "order=dc"]

        for idx, nic in enumerate(hw.nics):
            nic_driver = {
                NICModel.VIRTIO: "virtio-net-pci",
                NICModel.E1000: "e1000",
                NICModel.RTL8139: "rtl8139",
            }[nic.model]
            mac = nic.mac or f"52:54:00:{(vmid >> 16) & 0xFF:02X}:{(vmid >> 8) & 0xFF:02X}:{(vmid + idx) & 0xFF:02X}"
            tap_suffix = nic.id[-1] if nic.id else str(idx)
            tap_name = f"tap{vmid}i{tap_suffix}"
            cmd += [
                "-netdev",
                f"tap,id={nic.id},ifname={tap_name},script=no,downscript=no",
                "-device",
                f"{nic_driver},netdev={nic.id},mac={mac},id={nic.id}-dev",
            ]

        vnc_port = opt.vnc_port if opt.vnc_port is not None else (5900 + (vmid % 55000))
        cmd += ["-vnc", f"127.0.0.1:{vnc_port - 5900}"]
        cmd += ["-daemonize"]
        return cmd

    async def start_vm(self, vm: VirtualMachine) -> None:
        async with self._get_lock(vm.vmid):
            if self.is_running(vm.vmid):
                raise RuntimeError(f"VM {vm.vmid} is already running.")

            qemu_bin = shutil.which("qemu-system-x86_64")
            if qemu_bin is None:
                raise RuntimeError("qemu-system-x86_64 binary is not installed.")

            self.run_dir.mkdir(parents=True, exist_ok=True)
            self.log_dir.mkdir(parents=True, exist_ok=True)

            qmp_sock = self._get_qmp_socket(vm.vmid)
            serial_sock = self._get_serial_socket(vm.vmid)
            pid_file = self._get_pid_file(vm.vmid)
            qmp_sock.unlink(missing_ok=True)
            serial_sock.unlink(missing_ok=True)
            pid_file.unlink(missing_ok=True)

            cmd = self._build_cmd(vm, verify_files=True)
            cmd[0] = qemu_bin
            logger.info("Starting VM %s", vm.vmid)

            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            _, stderr = await asyncio.wait_for(proc.communicate(), timeout=30.0)

            if proc.returncode != 0:
                raise RuntimeError(f"QEMU failed to start: {stderr.decode(errors='replace').strip()}")

            for _ in range(30):
                if qmp_sock.exists():
                    break
                await asyncio.sleep(0.5)
            else:
                if pid_file.exists():
                    try:
                        pid = int(pid_file.read_text(encoding="utf-8").strip())
                        if self._verify_qemu_pid(pid, vm.vmid):
                            os.kill(pid, signal.SIGKILL)
                    except (ValueError, OSError):
                        pass
                raise RuntimeError("QMP socket never appeared.")

    async def stop_vm(self, vm: VirtualMachine, force: bool = False) -> None:
        async with self._get_lock(vm.vmid):
            if not self.is_running(vm.vmid):
                return

            pid_file = self._get_pid_file(vm.vmid)
            try:
                pid = int(pid_file.read_text(encoding="utf-8").strip())
            except (ValueError, OSError):
                pid_file.unlink(missing_ok=True)
                return

            if not self._verify_qemu_pid(pid, vm.vmid):
                pid_file.unlink(missing_ok=True)
                return

            if force:
                os.kill(pid, signal.SIGKILL)
                logger.info("Force killed VM %s (PID %s)", vm.vmid, pid)
            else:
                try:
                    async with QMPClient(self._get_qmp_socket(vm.vmid)) as qmp:
                        await qmp.system_powerdown()
                except (QMPError, OSError) as exc:
                    logger.error("Failed graceful shutdown via QMP for %s: %s", vm.vmid, exc)
                    if self._verify_qemu_pid(pid, vm.vmid):
                        os.kill(pid, signal.SIGKILL)

                for _ in range(60):
                    if not self.is_running(vm.vmid):
                        break
                    await asyncio.sleep(0.5)
                else:
                    logger.warning("Graceful shutdown timed out for VM %s, killing.", vm.vmid)
                    if self._verify_qemu_pid(pid, vm.vmid):
                        os.kill(pid, signal.SIGKILL)

            pid_file.unlink(missing_ok=True)
            self._get_qmp_socket(vm.vmid).unlink(missing_ok=True)
            self._get_serial_socket(vm.vmid).unlink(missing_ok=True)

    async def reset_vm(self, vm: VirtualMachine) -> None:
        async with self._get_lock(vm.vmid):
            if not self.is_running(vm.vmid):
                raise RuntimeError(f"VM {vm.vmid} is not running.")
            async with QMPClient(self._get_qmp_socket(vm.vmid)) as qmp:
                await qmp.system_reset()

    async def get_vm_stats(self, vm: VirtualMachine) -> dict[str, object]:
        if not self.is_running(vm.vmid):
            return {"status": "stopped", "running": False}
        try:
            async with QMPClient(self._get_qmp_socket(vm.vmid)) as qmp:
                status = await qmp.query_status()
                memory = await qmp.query_memory()
                base_mem = memory.get("base-memory", 0)
                mem_mb = int(base_mem) // (1024 * 1024) if isinstance(base_mem, (int, float)) else 0
                return {
                    "status": str(status.get("status", "unknown")),
                    "running": bool(status.get("running", False)),
                    "mem_total_mb": mem_mb,
                }
        except (QMPError, OSError, ValueError, TypeError):
            return {"status": "error", "running": False}
