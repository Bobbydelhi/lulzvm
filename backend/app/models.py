import ipaddress
import re
import secrets
from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, Field, field_validator

DNS_NAME = r"^[A-Za-z0-9]([A-Za-z0-9.-]{0,62})$"
ID_TOKEN = r"^[A-Za-z0-9_-]{1,64}$"
IFACE = r"^[A-Za-z0-9_.-]{1,15}$"
# A bare file name inside a pool: no separators, no leading dot.
FILE_NAME = r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$"
_MAC = re.compile(r"^([0-9A-F]{2}:){5}[0-9A-F]{2}$")

VMID = Annotated[int, Field(ge=100, le=999_999_999)]


def random_mac() -> str:
    return "52:54:00:" + ":".join(f"{secrets.randbelow(256):02X}" for _ in range(3))


def _mac(value: str | None) -> str:
    if not value or not value.strip():
        return random_mac()
    mac = value.strip().upper()
    if not _MAC.match(mac):
        raise ValueError(f"Invalid MAC address: {value!r}")
    return mac


def _ipv4_cidr(value: str, what: str) -> str:
    try:
        iface = ipaddress.ip_interface(value.strip())
    except ValueError:
        raise ValueError(f"{what} must be an IPv4 address in CIDR notation, e.g. 10.0.0.2/24") from None
    if iface.version != 4:
        raise ValueError(f"{what} must be IPv4")
    return str(iface)


def _blank_to_none(value: str | None) -> str | None:
    return (value.strip() or None) if value else None


DiskBus = StrEnum("DiskBus", "virtio scsi sata ide")
DiskCache = StrEnum("DiskCache", "none writeback writethrough directsync unsafe")
DiskAio = StrEnum("DiskAio", "io_uring threads native")
DiskFormat = StrEnum("DiskFormat", "qcow2 raw")
NICModel = StrEnum("NICModel", "virtio e1000 rtl8139")
Machine = StrEnum("Machine", "q35 pc")
Bios = StrEnum("Bios", "seabios ovmf")
CpuType = StrEnum("CpuType", "host max kvm64 qemu64")
OsType = StrEnum("OsType", "l26 win10 win11 other")


class Disk(BaseModel):
    id: str | None = Field(default=None, pattern=ID_TOKEN)
    bus: DiskBus = DiskBus.virtio
    storage: str = Field(default="local", pattern=ID_TOKEN)
    file: str | None = Field(default=None, pattern=FILE_NAME)
    format: DiskFormat = DiskFormat.qcow2
    size_gb: int = Field(default=10, ge=1, le=32768)
    cache: DiskCache = DiskCache.none
    aio: DiskAio = DiskAio.io_uring


class Nic(BaseModel):
    id: str | None = Field(default=None, pattern=ID_TOKEN)
    model: NICModel = NICModel.virtio
    bridge: str = Field(default="lulzbr0", pattern=IFACE)
    mac: str = Field(default_factory=random_mac)
    vlan: int = Field(default=0, ge=0, le=4094)

    @field_validator("mac")
    @classmethod
    def _check_mac(cls, value: str) -> str:
        return _mac(value)


class Hardware(BaseModel):
    memory_mb: int = Field(default=512, ge=32, le=1_048_576)
    cores: int = Field(default=1, ge=1, le=512)
    sockets: int = Field(default=1, ge=1, le=16)
    cpu_type: CpuType = CpuType.host
    machine: Machine = Machine.q35
    bios: Bios = Bios.seabios
    disks: list[Disk] = Field(default_factory=list)
    nics: list[Nic] = Field(default_factory=list)


class Boot(BaseModel):
    order: list[str] = Field(default_factory=list)
    cdrom: str | None = None


class Options(BaseModel):
    onboot: bool = False
    agent: bool = False
    tablet: bool = True


class VirtualMachine(BaseModel):
    """Persisted VM definition. Runtime state is never stored."""

    vmid: VMID
    name: str = Field(pattern=DNS_NAME)
    description: str = Field(default="", max_length=4096)
    ostype: OsType = OsType.l26
    created: str | None = None
    hardware: Hardware = Field(default_factory=Hardware)
    boot: Boot = Field(default_factory=Boot)
    options: Options = Field(default_factory=Options)

    def boot_order(self) -> list[str]:
        ids = [d.id for d in self.hardware.disks]
        return [i for i in self.boot.order if i in ids] + [i for i in ids if i not in self.boot.order]


class CreateVMRequest(BaseModel):
    vmid: VMID
    name: str = Field(pattern=DNS_NAME)
    description: str = Field(default="", max_length=4096)
    ostype: OsType = OsType.l26
    memory_mb: int = Field(default=512, ge=32, le=1_048_576)
    cores: int = Field(default=1, ge=1, le=512)
    sockets: int = Field(default=1, ge=1, le=16)
    cpu_type: CpuType = CpuType.host
    machine: Machine = Machine.q35
    bios: Bios = Bios.seabios
    disks: list[Disk] | None = Field(default=None, max_length=64)
    nics: list[Nic] | None = Field(default=None, max_length=32)
    disk_gb: int | None = Field(default=None, ge=1, le=32768)
    bridge: str | None = Field(default=None, pattern=IFACE)
    cdrom: str | None = Field(default=None, pattern=FILE_NAME)
    onboot: bool = False
    agent: bool = False
    tablet: bool = True

    _blank_cdrom = field_validator("cdrom", mode="before")(_blank_to_none)


class UpdateVMRequest(BaseModel):
    name: str | None = Field(default=None, pattern=DNS_NAME)
    description: str | None = Field(default=None, max_length=4096)
    ostype: OsType | None = None
    memory_mb: int | None = Field(default=None, ge=32, le=1_048_576)
    cores: int | None = Field(default=None, ge=1, le=512)
    sockets: int | None = Field(default=None, ge=1, le=16)
    cpu_type: CpuType | None = None
    machine: Machine | None = None
    bios: Bios | None = None
    bridge: str | None = Field(default=None, pattern=IFACE)
    cdrom: str | None = Field(default=None, pattern=FILE_NAME)
    onboot: bool | None = None
    agent: bool | None = None
    tablet: bool | None = None

    _blank_cdrom = field_validator("cdrom", mode="before")(_blank_to_none)


class ResizeDiskRequest(BaseModel):
    size_gb: int = Field(ge=1, le=32768)


class CreateContainerRequest(BaseModel):
    ctid: VMID
    name: str = Field(pattern=DNS_NAME)
    description: str = Field(default="", max_length=4096)
    template: str = Field(default="debian-12-standard", pattern=r"^[A-Za-z0-9._-]{1,64}$")
    memory_mb: int = Field(default=256, ge=32, le=1_048_576)
    cores: int = Field(default=1, ge=1, le=256)
    rootfs_gb: int = Field(default=8, ge=1, le=32768)
    bridge: str = Field(default="lulzbr0", pattern=IFACE)
    ip_cidr: str = "dhcp"
    autostart: bool = False
    unprivileged: bool = True

    @field_validator("ip_cidr", mode="before")
    @classmethod
    def _check_ip(cls, value: str | None) -> str:
        if not value or not str(value).strip() or str(value).strip().lower() == "dhcp":
            return "dhcp"
        return _ipv4_cidr(str(value), "Container IP")


class Container(CreateContainerRequest):
    created: str | None = None
    mac: str = Field(default_factory=random_mac)

    @field_validator("mac")
    @classmethod
    def _check_mac(cls, value: str) -> str:
        return _mac(value)


class UpdateContainerRequest(BaseModel):
    name: str | None = Field(default=None, pattern=DNS_NAME)
    description: str | None = Field(default=None, max_length=4096)
    memory_mb: int | None = Field(default=None, ge=32, le=1_048_576)
    cores: int | None = Field(default=None, ge=1, le=256)
    bridge: str | None = Field(default=None, pattern=IFACE)
    autostart: bool | None = None


class StoragePool(BaseModel):
    id: str = Field(pattern=ID_TOKEN)
    name: str = Field(min_length=1, max_length=128)
    type: Literal["dir"] = "dir"
    path: str
    enabled: bool = True


class CreateDiskRequest(BaseModel):
    pool_id: str = Field(default="local", pattern=ID_TOKEN)
    filename: str = Field(pattern=FILE_NAME)
    size_gb: int = Field(ge=1, le=32768)
    format: DiskFormat = DiskFormat.qcow2


class BridgeConfig(BaseModel):
    name: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_.-]{0,14}$")
    address: str | None = None
    autostart: bool = True
    interfaces: list[str] = Field(default_factory=list)

    @field_validator("address", mode="before")
    @classmethod
    def _check_address(cls, value: str | None) -> str | None:
        return _ipv4_cidr(value, "Bridge address") if value and value.strip() else None

    @field_validator("interfaces")
    @classmethod
    def _check_ports(cls, value: list[str]) -> list[str]:
        for name in value:
            if not re.fullmatch(IFACE, name):
                raise ValueError(f"Invalid interface name: {name!r}")
        return value


class NetworkConfig(BaseModel):
    bridges: list[BridgeConfig] = Field(default_factory=list)

    @field_validator("bridges")
    @classmethod
    def _unique(cls, value: list[BridgeConfig]) -> list[BridgeConfig]:
        names = [b.name for b in value]
        if len(set(names)) != len(names):
            raise ValueError("Duplicate bridge names")
        return value
