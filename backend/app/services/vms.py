import asyncio
import os
from datetime import UTC, datetime

import psutil

from app.errors import BadRequest, Conflict, LulzError, NotFound, Unavailable
from app.models import CreateVMRequest, Disk, Nic, UpdateVMRequest, VirtualMachine
from app.services.tasks import TaskManager
from app.storage_repo import TomlRepo

MiB = 1024 * 1024
GiB = 1024**3
PENDING_FREE = {"name", "description", "ostype", "onboot"}


def _free_index(prefix: str, taken: set[str]) -> str:
    return next(f"{prefix}{n}" for n in range(1024) if f"{prefix}{n}" not in taken)


class VMService:
    def __init__(self, repo: TomlRepo, runtime, storage, tasks: TaskManager, other_ids, bridge_exists):
        self.repo, self.runtime, self.storage, self.tasks, self.other_ids = repo, runtime, storage, tasks, other_ids
        self.bridge_exists = bridge_exists

    def _require_bridge(self, name: str) -> None:
        if not self.bridge_exists(name):
            raise BadRequest(f"Bridge '{name}' does not exist: create it under Network and apply it first")

    def _get(self, vmid: int) -> VirtualMachine:
        vm = self.repo.get(vmid)
        if vm is None:
            raise NotFound(f"VM {vmid} not found")
        return vm

    def view(self, vm: VirtualMachine, state: str = "stopped") -> dict:
        hw = vm.hardware
        maxmem = hw.memory_mb * MiB
        live = {"cpu": 0.0, "mem": 0, "uptime": 0, "pid": None}
        if state != "stopped":
            raw = self.runtime.stats(vm.vmid)
            cpu = raw["cpu"] / (hw.cores * hw.sockets)
            live = raw | {"cpu": min(1.0, max(0.0, cpu)), "mem": min(raw["mem"], maxmem)}
        return {
            "vmid": vm.vmid, "name": vm.name, "status": state, "created": vm.created,
            "description": vm.description, "ostype": vm.ostype.value,
            "memory_mb": hw.memory_mb, "cores": hw.cores, "sockets": hw.sockets,
            "cpu_type": hw.cpu_type.value, "machine": hw.machine.value, "bios": hw.bios.value,
            "bridge": hw.nics[0].bridge if hw.nics else None, "cdrom": vm.boot.cdrom,
            "onboot": vm.options.onboot, "vnc_port": None,
            "hardware": hw.model_dump(mode="json"),
            "boot": {"order": vm.boot_order(), "cdrom": vm.boot.cdrom},
            "options": vm.options.model_dump(mode="json"),
            "maxmem": maxmem, **live,
        }

    async def states(self, vms: list[VirtualMachine]) -> dict[int, str]:
        running = self.runtime.running_vmids()
        ids = [v.vmid for v in vms if v.vmid in running]
        found = await asyncio.gather(*(self.runtime.vm_state(i) for i in ids))
        return dict(zip(ids, found, strict=True))

    async def all(self) -> list[dict]:
        vms = self.repo.all()
        states = await self.states(vms)
        return [self.view(vm, states.get(vm.vmid, "stopped")) for vm in vms]

    async def get(self, vmid: int) -> dict:
        vm = self._get(vmid)
        return self.view(vm, await self.runtime.vm_state(vmid))

    async def status(self, vmid: int) -> dict:
        view = await self.get(vmid)
        return {
            "vmid": vmid, "name": view["name"], "status": view["status"], "qmpstatus": view["status"],
            "cpu": view["cpu"], "cpus": view["cores"] * view["sockets"], "mem": view["mem"],
            "maxmem": view["maxmem"], "uptime": view["uptime"], "pid": view["pid"],
        }

    def _require_stopped(self, vmid: int) -> None:
        if self.runtime.is_running(vmid):
            raise Conflict(f"VM {vmid} must be stopped for this change")

    def _fill_disk(self, vm: VirtualMachine, disk: Disk) -> Disk:
        taken = {d.id for d in vm.hardware.disks}
        files = {(d.storage, d.file) for d in vm.hardware.disks}
        if disk.id is None:
            disk.id = _free_index(disk.bus.value, taken)
        elif disk.id in taken:
            raise BadRequest(f"Duplicate disk id '{disk.id}'")
        pool_dir = self.storage.path(disk.storage)
        if disk.file is None:
            n = 0
            while (disk.storage, f"vm-{vm.vmid}-disk-{n}.{disk.format.value}") in files or (
                pool_dir / f"vm-{vm.vmid}-disk-{n}.{disk.format.value}"
            ).exists():
                n += 1
            disk.file = f"vm-{vm.vmid}-disk-{n}.{disk.format.value}"
        elif (disk.storage, disk.file) in files:
            raise BadRequest(f"Disk file '{disk.file}' is listed twice")
        return disk

    def _fill_nic(self, vm: VirtualMachine, nic: Nic) -> Nic:
        taken = {n.id for n in vm.hardware.nics}
        if nic.id is None:
            nic.id = _free_index("net", taken)
        elif nic.id in taken:
            raise BadRequest(f"Duplicate NIC id '{nic.id}'")
        self._require_bridge(nic.bridge)
        return nic

    async def _create_images(self, disks: list[Disk], log) -> list:
        made = []
        try:
            for d in disks:
                log(f"Creating {d.storage}:{d.file} ({d.size_gb} GB, {d.format.value})")
                made.append(await self.storage.create_image(d.storage, d.file, d.size_gb, d.format))
        except BaseException:
            for path in made:
                path.unlink(missing_ok=True)
            raise
        return made

    async def create(self, req: CreateVMRequest) -> dict:
        if req.vmid in self.repo.ids() | self.other_ids():
            raise Conflict(f"ID {req.vmid} is already in use by another guest")
        if req.cdrom:
            self.storage.require_iso(req.cdrom)
        vm = VirtualMachine(
            vmid=req.vmid, name=req.name, description=req.description, ostype=req.ostype,
            created=datetime.now(UTC).isoformat(),
            hardware={
                "memory_mb": req.memory_mb, "cores": req.cores, "sockets": req.sockets,
                "cpu_type": req.cpu_type, "machine": req.machine, "bios": req.bios,
            },
            boot={"cdrom": req.cdrom},
            options={"onboot": req.onboot, "agent": req.agent, "tablet": req.tablet},
        )
        disks = req.disks if req.disks is not None else [Disk(size_gb=req.disk_gb or 10)]
        nics = req.nics if req.nics is not None else [Nic(bridge=req.bridge or "lulzbr0")]
        try:
            for disk in disks:
                vm.hardware.disks.append(self._fill_disk(vm, disk))
        except NotFound as exc:
            raise BadRequest(str(exc)) from None
        for nic in nics:
            vm.hardware.nics.append(self._fill_nic(vm, nic))
        vm.boot.order = [d.id for d in vm.hardware.disks]

        async def op(log):
            if vm.hardware.memory_mb * MiB > psutil.virtual_memory().total:
                log("WARNING: VM memory exceeds host RAM")
            if vm.hardware.cores * vm.hardware.sockets > (os.cpu_count() or 1):
                log("WARNING: VM has more vCPUs than the host has CPUs")
            await self._create_images(vm.hardware.disks, log)
            self.repo.save(vm)
            log(f"VM {vm.vmid} created")

        await self.tasks.run("qmcreate", str(vm.vmid), op)
        return self.view(vm)

    async def update(self, vmid: int, req: UpdateVMRequest) -> dict:
        vm = self._get(vmid)
        changes = req.model_dump(exclude_unset=True)
        if changes.get("cdrom"):
            self.storage.require_iso(changes["cdrom"])
        hw = vm.hardware
        for key, value in changes.items():
            if key in ("name", "description", "ostype"):
                if value is not None:
                    setattr(vm, key, value)
            elif key == "cdrom":
                vm.boot.cdrom = value
            elif key in ("onboot", "agent", "tablet"):
                if value is not None:
                    setattr(vm.options, key, value)
            elif key == "bridge":
                if value is not None:
                    self._require_bridge(value)
                if value is not None and hw.nics:
                    hw.nics[0].bridge = value
                elif value is not None:
                    hw.nics.append(self._fill_nic(vm, Nic(bridge=value)))
            elif value is not None:
                setattr(hw, key, value)
        running = self.runtime.is_running(vmid)

        async def op(log):
            self.repo.save(vm)
            log(f"Updated: {', '.join(changes) or 'nothing'}")

        await self.tasks.run("qmconfig", str(vmid), op)
        view = self.view(vm, await self.runtime.vm_state(vmid))
        return view | ({"pending_restart": True} if running and set(changes) - PENDING_FREE else {})

    async def delete(self, vmid: int, purge: bool) -> None:
        vm = self._get(vmid)
        if self.runtime.is_running(vmid):
            raise Conflict(f"VM {vmid} is running; stop it first")

        async def op(log):
            if purge:
                for disk in vm.hardware.disks:
                    if disk.file.startswith(f"vm-{vmid}-disk-"):
                        (self.storage.path(disk.storage) / disk.file).unlink(missing_ok=True)
                        log(f"Removed {disk.storage}:{disk.file}")
                self.runtime.forget(vmid)
            self.repo.delete(vmid)

        await self.tasks.run("qmdestroy", str(vmid), op)

    def start(self, vmid: int) -> str:
        vm = self._get(vmid)
        if not self.runtime.available():
            raise Unavailable("qemu-system-x86_64 is not installed on this host")
        if self.runtime.is_running(vmid):
            raise Conflict(f"VM {vmid} is already running")

        async def op(log):
            log(f"Starting VM {vmid}")
            await self.runtime.start(vm, log)
            log(f"VM {vmid} is running")

        return self.tasks.start("qmstart", str(vmid), op)

    def _running_vm(self, vmid: int) -> VirtualMachine:
        vm = self._get(vmid)
        if not self.runtime.is_running(vmid):
            raise Conflict(f"VM {vmid} is not running")
        return vm

    def shutdown(self, vmid: int, timeout: int = 30) -> str:
        vm = self._running_vm(vmid)
        return self.tasks.start("qmshutdown", str(vmid), lambda log: self.runtime.shutdown(vm, timeout, log))

    def stop(self, vmid: int) -> str:
        vm = self._running_vm(vmid)
        return self.tasks.start("qmstop", str(vmid), lambda log: self.runtime.stop(vm, log))

    def reboot(self, vmid: int) -> str:
        vm = self._running_vm(vmid)
        return self.tasks.start("qmreboot", str(vmid), lambda log: self.runtime.reboot(vm, log))

    async def autostart(self) -> None:
        for vm in self.repo.all():
            if vm.options.onboot and not self.runtime.is_running(vm.vmid):
                try:
                    await self.tasks.wait(self.start(vm.vmid))
                except LulzError:
                    continue

    async def _edit_hardware(self, vmid: int, mutate) -> object:
        """Run a stopped-VM hardware change as a qmconfig task; `mutate(vm, log)` returns the result."""
        vm = self._get(vmid)
        self._require_stopped(vmid)

        async def op(log):
            result = await mutate(vm, log)
            self.repo.save(vm)
            return result

        return await self.tasks.run("qmconfig", str(vmid), op)

    async def add_disk(self, vmid: int, disk: Disk) -> dict:
        async def mutate(vm, log):
            try:
                self._fill_disk(vm, disk)
            except NotFound as exc:
                raise BadRequest(str(exc)) from None
            await self._create_images([disk], log)
            vm.hardware.disks.append(disk)
            vm.boot.order = vm.boot_order() + [disk.id]
            return disk.model_dump(mode="json")

        return await self._edit_hardware(vmid, mutate)

    def _disk(self, vm: VirtualMachine, disk_id: str) -> Disk:
        for d in vm.hardware.disks:
            if d.id == disk_id:
                return d
        raise NotFound(f"Disk '{disk_id}' not found on VM {vm.vmid}")

    async def delete_disk(self, vmid: int, disk_id: str, delete_file: bool) -> None:
        async def mutate(vm, log):
            disk = self._disk(vm, disk_id)
            if delete_file and (others := [v for v in self.storage.used_by(disk.storage, disk.file) if v != vmid]):
                raise Conflict(f"{disk.file} is also used by VM {others[0]}")
            vm.hardware.disks.remove(disk)
            vm.boot.order = [i for i in vm.boot.order if i != disk_id]
            if delete_file:
                (self.storage.path(disk.storage) / disk.file).unlink(missing_ok=True)
                log(f"Removed {disk.storage}:{disk.file}")

        await self._edit_hardware(vmid, mutate)

    async def resize_disk(self, vmid: int, disk_id: str, size_gb: int) -> dict:
        async def mutate(vm, log):
            disk = self._disk(vm, disk_id)
            if size_gb <= disk.size_gb:
                raise BadRequest(f"New size must be larger than the current {disk.size_gb} GB")
            await self.storage.resize_image(disk.storage, disk.file, size_gb)
            disk.size_gb = size_gb
            log(f"Resized {disk.file} to {size_gb} GB")
            return disk.model_dump(mode="json")

        return await self._edit_hardware(vmid, mutate)

    async def add_nic(self, vmid: int, nic: Nic) -> dict:
        async def mutate(vm, log):
            vm.hardware.nics.append(self._fill_nic(vm, nic))
            return nic.model_dump(mode="json")

        return await self._edit_hardware(vmid, mutate)

    def _nic(self, vm: VirtualMachine, nic_id: str) -> Nic:
        for n in vm.hardware.nics:
            if n.id == nic_id:
                return n
        raise NotFound(f"NIC '{nic_id}' not found on VM {vm.vmid}")

    async def update_nic(self, vmid: int, nic_id: str, nic: Nic) -> dict:
        async def mutate(vm, log):
            current = self._nic(vm, nic_id)
            self._require_bridge(nic.bridge)
            current.model, current.bridge, current.vlan = nic.model, nic.bridge, nic.vlan
            if "mac" in nic.model_fields_set:
                current.mac = nic.mac
            return current.model_dump(mode="json")

        return await self._edit_hardware(vmid, mutate)

    async def delete_nic(self, vmid: int, nic_id: str) -> None:
        async def mutate(vm, log):
            vm.hardware.nics.remove(self._nic(vm, nic_id))

        await self._edit_hardware(vmid, mutate)
