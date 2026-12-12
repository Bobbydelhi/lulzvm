"""Cached dependency injection providers for lulzVM API routers."""

from functools import lru_cache

from app.core.config import get_settings
from app.infrastructure.persistence.toml_repository import (
    TomlContainerRepository,
    TomlVMRepository,
)
from app.infrastructure.qemu.qemu_adapter import QemuAdapter
from app.infrastructure.system.node_monitor import (
    ContainerService,
    NetworkService,
    NodeMonitor,
    StorageService,
)
from app.ports.hypervisor import IHypervisor
from app.ports.repository import IContainerRepository, IVMRepository
from app.services.vm_service import VMService


@lru_cache
def get_vm_repository() -> IVMRepository:
    settings = get_settings()
    return TomlVMRepository(config_dir=settings.config_dir / "vms")


@lru_cache
def get_container_repository() -> IContainerRepository:
    settings = get_settings()
    return TomlContainerRepository(config_dir=settings.config_dir / "containers")


@lru_cache
def get_hypervisor() -> IHypervisor:
    settings = get_settings()
    return QemuAdapter(
        run_dir=settings.run_dir,
        log_dir=settings.log_dir / "vms",
        images_dir=settings.images_dir,
    )


@lru_cache
def get_vm_service() -> VMService:
    return VMService(
        hypervisor=get_hypervisor(),
        repository=get_vm_repository(),
    )


@lru_cache
def get_node_monitor() -> NodeMonitor:
    settings = get_settings()
    return NodeMonitor(
        data_dir=settings.data_dir,
        strict_hypervisor=settings.strict_hypervisor,
    )


@lru_cache
def get_storage_service() -> StorageService:
    settings = get_settings()
    return StorageService(
        config_dir=settings.config_dir,
        images_dir=settings.images_dir,
        strict_hypervisor=settings.strict_hypervisor,
    )


@lru_cache
def get_network_service() -> NetworkService:
    settings = get_settings()
    return NetworkService(config_dir=settings.config_dir)


@lru_cache
def get_container_service() -> ContainerService:
    settings = get_settings()
    return ContainerService(
        repository=get_container_repository(),
        lxc_dir=settings.lxc_dir,
        strict_hypervisor=settings.strict_hypervisor,
    )


def reset_dependency_caches() -> None:
    """Clear all @lru_cache dependency providers and settings cache."""
    for provider in (
        get_container_service,
        get_network_service,
        get_storage_service,
        get_node_monitor,
        get_vm_service,
        get_hypervisor,
        get_container_repository,
        get_vm_repository,
        get_settings,
    ):
        provider.cache_clear()
