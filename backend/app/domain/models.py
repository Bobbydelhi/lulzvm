"""Domain models, value objects, and API request/response contracts for lulzVM."""

import ipaddress
import re
import secrets
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

_MAC_RE = re.compile(r"^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")
_SAFE_IFACE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,15}$")
_BRIDGE_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,14}$")
_ID_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_CT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_TEMPLATE_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")


def _generate_mac() -> str:
    """Generate a locally-administered unicast MAC address using QEMU OUI."""
    return (
        f"52:54:00:{secrets.randbelow(256):02X}:"
        f"{secrets.randbelow(256):02X}:{secrets.randbelow(256):02X}"
    )


def _validate_clean_name(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("Name cannot be empty or whitespace")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("Name contains invalid control characters")
    return cleaned


class VMStatus(StrEnum):
    STOPPED = "stopped"
    RUNNING = "running"
    PAUSED = "paused"
    ERROR = "error"


class DiskBus(StrEnum):
    VIRTIO = "virtio"
    SCSI = "scsi"
    VIRTIO_SCSI = "virtio-scsi"
    IDE = "ide"
    SATA = "sata"


class DiskCache(StrEnum):
    NONE = "none"
    WRITEBACK = "writeback"
    WRITETHROUGH = "writethrough"
    DIRECTSYNC = "directsync"
    UNSAFE = "unsafe"


class DiskAio(StrEnum):
    IO_URING = "io_uring"
    THREADS = "threads"
    NATIVE = "native"


class DiskFormat(StrEnum):
    QCOW2 = "qcow2"
    RAW = "raw"


class NICModel(StrEnum):
    VIRTIO = "virtio"
    E1000 = "e1000"
    RTL8139 = "rtl8139"


class MachineType(StrEnum):
    Q35 = "q35"
    PC = "pc"


class BiosType(StrEnum):
    SEABIOS = "seabios"
    OVMF = "ovmf"


class CpuType(StrEnum):
    HOST = "host"
    MAX = "max"
    KVM64 = "kvm64"
    QEMU64 = "qemu64"


class ContainerStatus(StrEnum):
    STOPPED = "stopped"
    RUNNING = "running"
    FROZEN = "frozen"
    ERROR = "error"


class DiskConfig(BaseModel):
    id: str = Field(default="scsi0", min_length=1, max_length=32, pattern=_ID_TOKEN_RE.pattern)
    bus: DiskBus = DiskBus.VIRTIO
    storage: str = Field(default="local", min_length=1, max_length=64, pattern=_ID_TOKEN_RE.pattern)
    file: str = Field(min_length=1, max_length=255)
    size_gb: int = Field(default=10, ge=1, le=32768)
    cache: DiskCache = DiskCache.NONE
    aio: DiskAio = DiskAio.IO_URING


class NICConfig(BaseModel):
    id: str = Field(default="net0", min_length=1, max_length=32, pattern=_ID_TOKEN_RE.pattern)
    model: NICModel = NICModel.VIRTIO
    bridge: str = Field(default="lulzbr0", min_length=1, max_length=15, pattern=_SAFE_IFACE_RE.pattern)
    mac: str = Field(default_factory=_generate_mac)
    vlan: int = Field(default=0, ge=0, le=4094)

    @field_validator("mac", mode="before")
    @classmethod
    def validate_or_generate_mac(cls, value: str | None) -> str:
        if value is None or str(value).strip() == "":
            return _generate_mac()
        mac_str = str(value).strip().upper()
        if not _MAC_RE.fullmatch(mac_str):
            raise ValueError(f"Invalid MAC address format: {value!r}")
        return mac_str


class BootConfig(BaseModel):
    order: list[str] = Field(default_factory=lambda: ["scsi0"])
    cdrom: str | None = None

    @field_validator("cdrom", mode="before")
    @classmethod
    def normalize_cdrom(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = str(value).strip()
        return stripped or None


class VMHardware(BaseModel):
    memory_mb: int = Field(default=512, ge=32, le=1048576)
    cores: int = Field(default=1, ge=1, le=512)
    sockets: int = Field(default=1, ge=1, le=16)
    cpu_type: CpuType = CpuType.HOST
    machine: MachineType = MachineType.Q35
    bios: BiosType = BiosType.SEABIOS
    disks: list[DiskConfig] = Field(default_factory=list)
    nics: list[NICConfig] = Field(default_factory=list)


class VMOptions(BaseModel):
    onboot: bool = False
    agent: bool = False
    tablet: bool = True
    vnc_port: int | None = Field(default=None, ge=5900, le=65535)


class VirtualMachine(BaseModel):
    vmid: int = Field(ge=100, le=999999999)
    name: str = Field(min_length=1, max_length=64)
    status: VMStatus = VMStatus.STOPPED
    created: str | None = None
    hardware: VMHardware = Field(default_factory=VMHardware)
    boot: BootConfig = Field(default_factory=BootConfig)
    options: VMOptions = Field(default_factory=VMOptions)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return _validate_clean_name(value)

    def is_running(self) -> bool:
        return self.status == VMStatus.RUNNING


class CreateVMRequest(BaseModel):
    """Supports both flat UI/API payloads and nested domain payloads."""

    vmid: int = Field(ge=100, le=999999999)
    name: str = Field(min_length=1, max_length=64)
    memory_mb: int = Field(default=512, ge=32, le=1048576)
    cores: int = Field(default=1, ge=1, le=512)
    sockets: int = Field(default=1, ge=1, le=16)
    disk_gb: int | None = Field(default=None, ge=1, le=32768)
    disks: list[DiskConfig] | None = None
    nics: list[NICConfig] | None = None
    cdrom: str | None = None
    onboot: bool = False
    bios: BiosType = BiosType.SEABIOS
    machine: MachineType = MachineType.Q35
    cpu_type: CpuType = CpuType.HOST
    bridge: str = Field(default="lulzbr0", min_length=1, max_length=15, pattern=_SAFE_IFACE_RE.pattern)
    hardware: VMHardware | None = None
    boot: BootConfig | None = None
    options: VMOptions | None = None

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return _validate_clean_name(value)

    @field_validator("cdrom", mode="before")
    @classmethod
    def normalize_cdrom(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = str(value).strip()
        return stripped or None

    def to_domain(self) -> VirtualMachine:
        fields_set = self.model_fields_set

        if self.hardware is not None:
            hw = self.hardware.model_copy(deep=True)
            if "memory_mb" in fields_set:
                hw.memory_mb = self.memory_mb
            if "cores" in fields_set:
                hw.cores = self.cores
            if "sockets" in fields_set:
                hw.sockets = self.sockets
            if "cpu_type" in fields_set:
                hw.cpu_type = self.cpu_type
            if "machine" in fields_set:
                hw.machine = self.machine
            if "bios" in fields_set:
                hw.bios = self.bios
            if "disks" in fields_set and self.disks is not None:
                hw.disks = [d.model_copy(deep=True) for d in self.disks]
            elif not hw.disks and self.disk_gb is not None:
                hw.disks = [
                    DiskConfig(
                        id="scsi0",
                        bus=DiskBus.VIRTIO,
                        storage="local",
                        file=f"vm-{self.vmid}-disk-0.qcow2",
                        size_gb=self.disk_gb,
                    )
                ]
            if "nics" in fields_set and self.nics is not None:
                hw.nics = [n.model_copy(deep=True) for n in self.nics]
            elif "bridge" in fields_set:
                if hw.nics:
                    hw.nics[0].bridge = self.bridge
                else:
                    hw.nics = [NICConfig(id="net0", model=NICModel.VIRTIO, bridge=self.bridge)]
        else:
            if self.disks is not None:
                disks = [d.model_copy(deep=True) for d in self.disks]
            elif self.disk_gb is not None:
                disks = [
                    DiskConfig(
                        id="scsi0",
                        bus=DiskBus.VIRTIO,
                        storage="local",
                        file=f"vm-{self.vmid}-disk-0.qcow2",
                        size_gb=self.disk_gb,
                    )
                ]
            else:
                disks = []

            if self.nics is not None:
                nics = [n.model_copy(deep=True) for n in self.nics]
            else:
                nics = [NICConfig(id="net0", model=NICModel.VIRTIO, bridge=self.bridge)]

            hw = VMHardware(
                memory_mb=self.memory_mb,
                cores=self.cores,
                sockets=self.sockets,
                cpu_type=self.cpu_type,
                machine=self.machine,
                bios=self.bios,
                disks=disks,
                nics=nics,
            )

        boot = self.boot.model_copy(deep=True) if self.boot is not None else BootConfig()
        if "cdrom" in fields_set:
            boot.cdrom = self.cdrom

        options = self.options.model_copy(deep=True) if self.options is not None else VMOptions()
        if "onboot" in fields_set:
            options.onboot = self.onboot

        return VirtualMachine(
            vmid=self.vmid,
            name=self.name,
            status=VMStatus.STOPPED,
            hardware=hw,
            boot=boot,
            options=options,
        )


class UpdateVMRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=64)
    memory_mb: int | None = Field(default=None, ge=32, le=1048576)
    cores: int | None = Field(default=None, ge=1, le=512)
    sockets: int | None = Field(default=None, ge=1, le=16)
    cpu_type: CpuType | None = None
    machine: MachineType | None = None
    bios: BiosType | None = None
    bridge: str | None = Field(default=None, min_length=1, max_length=15, pattern=_SAFE_IFACE_RE.pattern)
    cdrom: str | None = None
    onboot: bool | None = None
    tablet: bool | None = None
    vnc_port: int | None = Field(default=None, ge=5900, le=65535)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _validate_clean_name(value)

    @field_validator("cdrom", mode="before")
    @classmethod
    def normalize_cdrom(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = str(value).strip()
        return stripped or None


class VMResponse(BaseModel):
    vmid: int
    name: str
    status: VMStatus
    created: str | None = None
    memory_mb: int
    cores: int
    bios: BiosType
    machine: MachineType
    cpu_type: CpuType
    bridge: str
    cdrom: str | None = None
    onboot: bool = False
    vnc_port: int | None = None
    hardware: VMHardware
    boot: BootConfig
    options: VMOptions

    @model_validator(mode="before")
    @classmethod
    def coerce_from_domain(cls, data: object) -> object:
        if isinstance(data, VirtualMachine):
            return cls._domain_to_payload(data)
        if isinstance(data, dict) and "hardware" in data and "memory_mb" not in data:
            vm = VirtualMachine.model_validate(data)
            return cls._domain_to_payload(vm)
        return data

    @staticmethod
    def _domain_to_payload(vm: VirtualMachine, default_vnc_port: int | None = None) -> dict[str, object]:
        bridge = vm.hardware.nics[0].bridge if vm.hardware.nics else "lulzbr0"
        vnc_port = (
            vm.options.vnc_port
            if vm.options.vnc_port is not None
            else (default_vnc_port if default_vnc_port is not None else 5900 + (vm.vmid % 55000))
        )
        return {
            "vmid": vm.vmid,
            "name": vm.name,
            "status": vm.status,
            "created": vm.created,
            "memory_mb": vm.hardware.memory_mb,
            "cores": vm.hardware.cores,
            "bios": vm.hardware.bios,
            "machine": vm.hardware.machine,
            "cpu_type": vm.hardware.cpu_type,
            "bridge": bridge,
            "cdrom": vm.boot.cdrom,
            "onboot": vm.options.onboot,
            "vnc_port": vnc_port,
            "hardware": vm.hardware,
            "boot": vm.boot,
            "options": vm.options,
        }

    @classmethod
    def from_domain(cls, vm: VirtualMachine, default_vnc_port: int | None = None) -> "VMResponse":
        return cls.model_validate(cls._domain_to_payload(vm, default_vnc_port=default_vnc_port))


class LXCContainer(BaseModel):
    ctid: int = Field(ge=100, le=999999999)
    name: str = Field(min_length=1, max_length=64, pattern=_CT_NAME_RE.pattern)
    status: ContainerStatus = ContainerStatus.STOPPED
    template: str = Field(default="debian-12-standard", min_length=1, max_length=128, pattern=_TEMPLATE_RE.pattern)
    memory_mb: int = Field(default=256, ge=32, le=1048576)
    cores: int = Field(default=1, ge=1, le=256)
    rootfs_gb: int = Field(default=8, ge=1, le=32768)
    bridge: str = Field(default="lulzbr0", min_length=1, max_length=15, pattern=_SAFE_IFACE_RE.pattern)
    ip_cidr: str = Field(default="dhcp", min_length=1, max_length=64)
    autostart: bool = False
    unprivileged: bool = True
    created: str | None = None
    mac: str = Field(default_factory=_generate_mac)

    @field_validator("ip_cidr", mode="before")
    @classmethod
    def validate_ip_cidr(cls, value: str | None) -> str:
        if value is None or str(value).strip() == "":
            return "dhcp"
        raw = str(value).strip()
        if raw.lower() == "dhcp":
            return "dhcp"
        iface = ipaddress.ip_interface(raw)
        if iface.version != 4:
            raise ValueError("Container IP must be IPv4 CIDR or 'dhcp'")
        return str(iface)

    @field_validator("mac", mode="before")
    @classmethod
    def validate_or_generate_mac(cls, value: str | None) -> str:
        if value is None or str(value).strip() == "":
            return _generate_mac()
        mac_str = str(value).strip().upper()
        if not _MAC_RE.fullmatch(mac_str):
            raise ValueError(f"Invalid MAC address format: {value!r}")
        return mac_str

    def is_running(self) -> bool:
        return self.status == ContainerStatus.RUNNING


class CreateContainerRequest(BaseModel):
    ctid: int = Field(ge=100, le=999999999)
    name: str = Field(min_length=1, max_length=64, pattern=_CT_NAME_RE.pattern)
    template: str = Field(default="debian-12-standard", min_length=1, max_length=128, pattern=_TEMPLATE_RE.pattern)
    memory_mb: int = Field(default=256, ge=32, le=1048576)
    cores: int = Field(default=1, ge=1, le=256)
    rootfs_gb: int = Field(default=8, ge=1, le=32768)
    bridge: str = Field(default="lulzbr0", min_length=1, max_length=15, pattern=_SAFE_IFACE_RE.pattern)
    ip_cidr: str = Field(default="dhcp", min_length=1, max_length=64)
    autostart: bool = False
    unprivileged: bool = True

    @field_validator("ip_cidr", mode="before")
    @classmethod
    def validate_ip_cidr(cls, value: str | None) -> str:
        if value is None or str(value).strip() == "":
            return "dhcp"
        raw = str(value).strip()
        if raw.lower() == "dhcp":
            return "dhcp"
        iface = ipaddress.ip_interface(raw)
        if iface.version != 4:
            raise ValueError("Container IP must be IPv4 CIDR or 'dhcp'")
        return str(iface)

    def to_domain(self) -> LXCContainer:
        return LXCContainer(
            ctid=self.ctid,
            name=self.name,
            status=ContainerStatus.STOPPED,
            template=self.template,
            memory_mb=self.memory_mb,
            cores=self.cores,
            rootfs_gb=self.rootfs_gb,
            bridge=self.bridge,
            ip_cidr=self.ip_cidr,
            autostart=self.autostart,
            unprivileged=self.unprivileged,
        )


class ContainerResponse(BaseModel):
    ctid: int
    name: str
    status: ContainerStatus
    template: str
    memory_mb: int
    cores: int
    rootfs_gb: int
    bridge: str
    ip_cidr: str
    autostart: bool
    unprivileged: bool
    created: str | None = None
    runtime: str = "lxc"

    @model_validator(mode="before")
    @classmethod
    def coerce_from_domain(cls, data: object) -> object:
        if isinstance(data, LXCContainer):
            return cls._domain_to_payload(data)
        return data

    @staticmethod
    def _domain_to_payload(ct: LXCContainer, runtime: str = "lxc") -> dict[str, object]:
        return {
            "ctid": ct.ctid,
            "name": ct.name,
            "status": ct.status,
            "template": ct.template,
            "memory_mb": ct.memory_mb,
            "cores": ct.cores,
            "rootfs_gb": ct.rootfs_gb,
            "bridge": ct.bridge,
            "ip_cidr": ct.ip_cidr,
            "autostart": ct.autostart,
            "unprivileged": ct.unprivileged,
            "created": ct.created,
            "runtime": runtime,
        }

    @classmethod
    def from_domain(cls, ct: LXCContainer, runtime: str = "lxc") -> "ContainerResponse":
        return cls.model_validate(cls._domain_to_payload(ct, runtime=runtime))


class NodeStatsResponse(BaseModel):
    hostname: str
    cpu_usage: float
    cpu_count: int
    mem_used_gb: float
    mem_total_gb: float
    mem_percent: float
    disk_used_gb: float
    disk_total_gb: float
    disk_percent: float
    kvm_available: bool
    hypervisor_mode: Literal["kvm", "tcg", "dev-simulated"]
    qemu_version: str
    uptime_seconds: int
    load_avg: list[float]
    lulzvm_version: str = "2.0.0"


class StoragePoolModel(BaseModel):
    id: str = Field(min_length=1, max_length=64, pattern=_ID_TOKEN_RE.pattern)
    name: str = Field(min_length=1, max_length=128)
    type: Literal["dir", "zfs"] = "dir"
    path: str | None = None
    dataset: str | None = None
    enabled: bool = True
    total_gb: float | None = None
    used_gb: float | None = None
    free_gb: float | None = None
    zfs_used: str | None = None
    zfs_available: str | None = None


class CreateDiskRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    pool_id: str = Field(default="local", min_length=1, max_length=64, pattern=_ID_TOKEN_RE.pattern)
    filename: str = Field(min_length=1, max_length=255)
    size_gb: int = Field(ge=1, le=32768)
    fmt: DiskFormat = Field(default=DiskFormat.QCOW2, alias="format")


class DiskCreatedResponse(BaseModel):
    pool_id: str
    filename: str
    path: str
    status: str = "created"
    format: str | None = None
    size_gb: int | None = None


class ISOUploadResponse(BaseModel):
    filename: str
    size_bytes: int = 0
    status: str = "uploaded"


class NetworkInterfaceModel(BaseModel):
    name: str
    isup: bool
    speed: int = 0
    ip: str = ""
    mac: str | None = None


class BridgeConfig(BaseModel):
    name: str = Field(min_length=1, max_length=15, pattern=_BRIDGE_NAME_RE.pattern)
    address: str | None = None
    autostart: bool = True
    interfaces: list[str] = Field(default_factory=list)

    @field_validator("address", mode="before")
    @classmethod
    def validate_ipv4_cidr(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = str(value).strip()
        if not stripped:
            return None
        iface = ipaddress.ip_interface(stripped)
        if iface.version != 4:
            raise ValueError("Bridge address must be a valid IPv4 CIDR")
        return str(iface)

    @field_validator("interfaces")
    @classmethod
    def validate_interfaces(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for iface in value:
            name = iface.strip()
            if not _SAFE_IFACE_RE.fullmatch(name):
                raise ValueError(f"Invalid network interface name: {iface!r}")
            cleaned.append(name)
        return cleaned


class NetworkConfig(BaseModel):
    bridges: list[BridgeConfig] = Field(default_factory=list)


class AuthStatusResponse(BaseModel):
    auth_required: bool
    authenticated: bool
    mode: str
