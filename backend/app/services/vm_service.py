"""Virtual machine application service orchestrating repository and hypervisor ports."""

import logging
from datetime import UTC, datetime

from app.domain.models import (
    CreateVMRequest,
    NICConfig,
    UpdateVMRequest,
    VirtualMachine,
    VMStatus,
)
from app.ports.hypervisor import IHypervisor
from app.ports.repository import IVMRepository

logger = logging.getLogger("lulzvm.services")


class VMNotFoundError(LookupError):
    """Raised when a requested virtual machine does not exist."""


class VMConflictError(RuntimeError):
    """Raised on duplicate VMID or invalid lifecycle state transitions."""


class HypervisorOperationError(RuntimeError):
    """Raised when the hypervisor adapter fails to execute an operation."""


def _default_vnc_port(vmid: int) -> int:
    return 5900 + (vmid % 55000)


class VMService:
    def __init__(self, hypervisor: IHypervisor, repository: IVMRepository):
        self.hypervisor = hypervisor
        self.repository = repository

    @staticmethod
    def _default_vnc_port(vmid: int) -> int:
        return _default_vnc_port(vmid)

    def get_all(self) -> list[VirtualMachine]:
        vms = self.repository.get_all()
        running_vmids = self.hypervisor.get_running_vmids()
        for vm in vms:
            vm.status = VMStatus.RUNNING if vm.vmid in running_vmids else VMStatus.STOPPED
            if vm.options.vnc_port is None:
                vm.options.vnc_port = self._default_vnc_port(vm.vmid)
        return vms

    def get_by_id(self, vmid: int) -> VirtualMachine | None:
        vm = self.repository.get_by_id(vmid)
        if vm is None:
            return None
        vm.status = VMStatus.RUNNING if self.hypervisor.is_running(vm.vmid) else VMStatus.STOPPED
        if vm.options.vnc_port is None:
            vm.options.vnc_port = self._default_vnc_port(vm.vmid)
        return vm

    def create(self, vm_or_req: VirtualMachine | CreateVMRequest) -> VirtualMachine:
        vm = (
            vm_or_req.to_domain()
            if isinstance(vm_or_req, CreateVMRequest)
            else vm_or_req.model_copy(deep=True)
        )
        if self.repository.get_by_id(vm.vmid) is not None:
            raise VMConflictError(f"VM {vm.vmid} already exists.")

        vm.created = datetime.now(UTC).isoformat()
        vm.status = VMStatus.STOPPED
        if vm.options.vnc_port is None:
            vm.options.vnc_port = self._default_vnc_port(vm.vmid)

        self.repository.save(vm)
        logger.info("Created VM %s", vm.vmid)
        return vm

    def update(
        self,
        vmid: int,
        req: UpdateVMRequest | None = None,
        **kwargs: object,
    ) -> VirtualMachine:
        vm = self.repository.get_by_id(vmid)
        if vm is None:
            raise VMNotFoundError(f"VM {vmid} not found.")

        payload_req = req if req is not None else UpdateVMRequest.model_validate(kwargs)
        updates = payload_req.model_dump(exclude_unset=True)

        if "name" in updates and updates["name"] is not None:
            vm.name = updates["name"]
        if "memory_mb" in updates and updates["memory_mb"] is not None:
            vm.hardware.memory_mb = updates["memory_mb"]
        if "cores" in updates and updates["cores"] is not None:
            vm.hardware.cores = updates["cores"]
        if "sockets" in updates and updates["sockets"] is not None:
            vm.hardware.sockets = updates["sockets"]
        if "cpu_type" in updates and updates["cpu_type"] is not None:
            vm.hardware.cpu_type = updates["cpu_type"]
        if "machine" in updates and updates["machine"] is not None:
            vm.hardware.machine = updates["machine"]
        if "bios" in updates and updates["bios"] is not None:
            vm.hardware.bios = updates["bios"]
        if "bridge" in updates and updates["bridge"] is not None:
            if vm.hardware.nics:
                vm.hardware.nics[0].bridge = updates["bridge"]
            else:
                vm.hardware.nics.append(NICConfig(bridge=updates["bridge"]))
        if "cdrom" in updates:
            vm.boot.cdrom = updates["cdrom"] or None
        if "onboot" in updates and updates["onboot"] is not None:
            vm.options.onboot = updates["onboot"]
        if "tablet" in updates and updates["tablet"] is not None:
            vm.options.tablet = updates["tablet"]
        if "vnc_port" in updates and updates["vnc_port"] is not None:
            vm.options.vnc_port = updates["vnc_port"]

        if vm.options.vnc_port is None:
            vm.options.vnc_port = self._default_vnc_port(vm.vmid)

        vm.status = VMStatus.RUNNING if self.hypervisor.is_running(vm.vmid) else VMStatus.STOPPED
        self.repository.save(vm)
        logger.info("Updated VM %s", vm.vmid)
        return vm

    async def start(self, vmid: int) -> VirtualMachine:
        vm = self.repository.get_by_id(vmid)
        if vm is None:
            raise VMNotFoundError(f"VM {vmid} not found.")
        if self.hypervisor.is_running(vmid):
            raise VMConflictError(f"VM {vmid} is already running.")

        if vm.options.vnc_port is None:
            vm.options.vnc_port = self._default_vnc_port(vmid)

        try:
            await self.hypervisor.start_vm(vm)
        except Exception as exc:
            vm.status = VMStatus.ERROR
            self.repository.save(vm)
            raise HypervisorOperationError(f"Failed to start VM {vmid}: {exc}") from exc

        vm.status = VMStatus.RUNNING
        self.repository.save(vm)
        return vm

    async def stop(self, vmid: int, force: bool = False) -> VirtualMachine:
        vm = self.repository.get_by_id(vmid)
        if vm is None:
            raise VMNotFoundError(f"VM {vmid} not found.")
        if not self.hypervisor.is_running(vmid):
            raise VMConflictError(f"VM {vmid} is not running.")

        try:
            await self.hypervisor.stop_vm(vm, force=force)
        except Exception as exc:
            raise HypervisorOperationError(f"Failed to stop VM {vmid}: {exc}") from exc

        vm.status = VMStatus.STOPPED
        self.repository.save(vm)
        return vm

    async def reset(self, vmid: int) -> VirtualMachine:
        vm = self.repository.get_by_id(vmid)
        if vm is None:
            raise VMNotFoundError(f"VM {vmid} not found.")
        if not self.hypervisor.is_running(vmid):
            raise VMConflictError(f"VM {vmid} is not running.")

        try:
            await self.hypervisor.reset_vm(vm)
        except Exception as exc:
            raise HypervisorOperationError(f"Failed to reset VM {vmid}: {exc}") from exc

        vm.status = VMStatus.RUNNING
        return vm

    def delete(self, vmid: int) -> None:
        vm = self.repository.get_by_id(vmid)
        if vm is None:
            raise VMNotFoundError(f"VM {vmid} not found.")
        if self.hypervisor.is_running(vmid):
            raise VMConflictError(f"Cannot delete running VM {vmid}. Stop it first.")

        self.repository.delete(vmid)
        logger.info("Deleted VM %s", vmid)

    def get_vnc_port(self, vmid: int) -> int:
        vm = self.repository.get_by_id(vmid)
        if vm is None:
            raise VMNotFoundError(f"VM {vmid} not found.")
        return vm.options.vnc_port if vm.options.vnc_port is not None else self._default_vnc_port(vmid)

    async def get_stats(self, vmid: int) -> dict[str, object]:
        vm = self.repository.get_by_id(vmid)
        if vm is None:
            raise VMNotFoundError(f"VM {vmid} not found.")
        return await self.hypervisor.get_vm_stats(vm)
