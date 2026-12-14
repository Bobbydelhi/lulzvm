from dataclasses import dataclass
from typing import Any

from fastapi import Request

from app.config import Settings
from app.models import Container, VirtualMachine
from app.services.containers import ContainerService
from app.services.events import EventLog
from app.services.metrics import ResourceService
from app.services.network import NetworkService
from app.services.node import NodeService
from app.services.storage import StorageService, sparse_create, sparse_resize
from app.services.tasks import TaskManager
from app.services.vms import VMService
from app.storage_repo import TomlRepo


@dataclass
class Services:
    settings: Settings
    events: EventLog
    tasks: TaskManager
    runtime: Any
    lxc: Any
    storage: StorageService
    network: NetworkService
    node: NodeService
    vms: VMService
    cts: ContainerService
    resources: ResourceService
    fake_net: Any = None


def build_services(s: Settings) -> Services:
    vm_repo = TomlRepo(s.config_dir / "vms", VirtualMachine, "vmid")
    ct_repo = TomlRepo(s.config_dir / "containers", Container, "ctid")
    events = EventLog(s.node_name)
    tasks = TaskManager(s.node_name, s.tasks_dir, events)
    fake_net = None
    storage_args = {}
    if s.dev_fake:
        from app.dev_fake import FakeLxc, FakeNet, FakeRuntime

        runtime, lxc, fake_net = FakeRuntime(s.data_dir / "run"), FakeLxc(), FakeNet()
        storage_args = {"imager": sparse_create, "resizer": sparse_resize}
        net_args = {"runner": fake_net.run, "exists": fake_net.exists}
    storage = StorageService(s.config_dir, s.images_dir, vm_repo, **storage_args)
    if not s.dev_fake:
        from app.runtime.lxc import LxcRuntime
        from app.runtime.qemu import QemuRuntime

        runtime, lxc, net_args = QemuRuntime(s.run_dir, s.vm_dir, storage), LxcRuntime(s.lxc_dir), {}

    def bridge_users(name: str) -> list[int]:
        vms = [v.vmid for v in vm_repo.all() if any(n.bridge == name for n in v.hardware.nics)]
        return vms + [c.ctid for c in ct_repo.all() if c.bridge == name]

    network = NetworkService(s.config_dir, s.data_dir / "network-applied.json", bridge_users, **net_args)
    node = NodeService(s.node_name, s.data_dir, runtime, lxc)
    vms = VMService(vm_repo, runtime, storage, tasks, ct_repo.ids, network.bridge_defined)
    cts = ContainerService(ct_repo, lxc, tasks, vm_repo.ids, network.bridge_defined)
    resources = ResourceService(node, vms, cts, storage, tasks, events)
    return Services(s, events, tasks, runtime, lxc, storage, network, node, vms, cts, resources, fake_net)


def svc(request: Request) -> Services:
    return request.app.state.svc
