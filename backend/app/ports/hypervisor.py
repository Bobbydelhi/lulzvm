"""Hypervisor port interface."""

from abc import ABC, abstractmethod

from app.domain.models import VirtualMachine


class IHypervisor(ABC):
    @abstractmethod
    async def start_vm(self, vm: VirtualMachine) -> None:
        """Starts the virtual machine."""

    @abstractmethod
    async def stop_vm(self, vm: VirtualMachine, force: bool = False) -> None:
        """Stops the virtual machine gracefully or forcefully."""

    @abstractmethod
    async def reset_vm(self, vm: VirtualMachine) -> None:
        """Resets a running virtual machine."""

    @abstractmethod
    async def get_vm_stats(self, vm: VirtualMachine) -> dict[str, object]:
        """Returns runtime statistics for the virtual machine."""

    @abstractmethod
    def is_running(self, vmid: int) -> bool:
        """Returns True if the VM process is currently running on the host."""

    @abstractmethod
    def get_running_vmids(self) -> set[int]:
        """Returns the set of VMIDs with verified running hypervisor processes."""
