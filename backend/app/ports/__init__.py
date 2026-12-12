"""Application port interfaces."""

from app.ports.hypervisor import IHypervisor
from app.ports.repository import IContainerRepository, IVMRepository

__all__ = [
    "IContainerRepository",
    "IHypervisor",
    "IVMRepository",
]
