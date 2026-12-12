"""Repository port interfaces for VMs and LXC containers."""

from abc import ABC, abstractmethod

from app.domain.models import LXCContainer, VirtualMachine


class IVMRepository(ABC):
    @abstractmethod
    def get_by_id(self, vmid: int) -> VirtualMachine | None:
        """Retrieves a VM by its ID."""

    @abstractmethod
    def get_all(self) -> list[VirtualMachine]:
        """Retrieves all VMs."""

    @abstractmethod
    def save(self, vm: VirtualMachine) -> None:
        """Saves or updates a VM."""

    @abstractmethod
    def delete(self, vmid: int) -> None:
        """Deletes a VM configuration."""


class IContainerRepository(ABC):
    @abstractmethod
    def get_by_id(self, ctid: int) -> LXCContainer | None:
        """Retrieves an LXC container by its ID."""

    @abstractmethod
    def get_all(self) -> list[LXCContainer]:
        """Retrieves all LXC containers."""

    @abstractmethod
    def save(self, container: LXCContainer) -> None:
        """Saves or updates an LXC container."""

    @abstractmethod
    def delete(self, ctid: int) -> None:
        """Deletes an LXC container configuration."""
