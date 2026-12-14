import subprocess
import sys

import pytest

from app.models import Bios, Disk, DiskBus, Nic, VirtualMachine
from app.runtime.qemu import QemuRuntime, tap_name


class Pools:
    def __init__(self, root):
        self.root = root

    def path(self, _pool):
        return self.root

    def iso_dir(self):
        return self.root


@pytest.fixture
def runtime(tmp_path):
    return QemuRuntime(tmp_path / "run", tmp_path / "vms", Pools(tmp_path / "images"))


def vm(**hw):
    return VirtualMachine(
        vmid=150, name="debian-uefi",
        hardware={
            "memory_mb": 2048, "cores": 2,
            "disks": [Disk(id="virtio0", file="vm-150-disk-0.qcow2")],
            "nics": [Nic(id="net0", bridge="lulzbr0", mac="52:54:00:12:34:56")], **hw,
        },
        boot={"cdrom": "debian-12.iso"},
    )


def test_command_has_unix_vnc_cdrom_boot_and_taps(runtime, tmp_path):
    cmd = runtime.command(vm())
    joined = " ".join(cmd)
    assert cmd[cmd.index("-vnc") + 1] == f"unix:{tmp_path}/run/vnc-150.sock"
    assert f"file={tmp_path}/images/vm-150-disk-0.qcow2" in joined and "format=qcow2" in joined
    assert "if=none,id=cd0,media=cdrom,readonly=on" in joined and "ide-cd,drive=cd0,bootindex=0" in joined
    assert "-cdrom" not in cmd and "-boot" not in cmd
    assert "virtio-blk-pci,drive=drive-virtio0,id=virtio0,bootindex=1" in joined
    assert f"ifname={tap_name(150, 0)}" in joined and "tap150i0" in joined
    assert "mac=52:54:00:12:34:56" in joined and cmd[-1] == "-daemonize"


def test_boot_order_sata_units_and_agent(runtime):
    machine = vm(disks=[
        Disk(id="sata0", bus=DiskBus.sata, file="a.qcow2"), Disk(id="sata1", bus=DiskBus.sata, file="b.qcow2"),
        Disk(id="scsi0", bus=DiskBus.scsi, file="c.qcow2"),
    ])
    machine.boot.order = ["scsi0"]
    machine.options.agent = True
    joined = " ".join(runtime.command(machine))
    assert "scsi-hd,bus=scsihw0.0,drive=drive-scsi0,id=scsi0,bootindex=1" in joined
    assert "bus=ahci0.0,drive=drive-sata0,id=sata0,bootindex=2" in joined
    assert "bus=ahci0.1,drive=drive-sata1,id=sata1,bootindex=3" in joined
    assert "org.qemu.guest_agent.0" in joined


def test_ovmf_nvram_is_persistent_not_in_run_dir(runtime, tmp_path, monkeypatch):
    monkeypatch.setattr("app.runtime.qemu._first", lambda paths: tmp_path / "OVMF_CODE.fd")
    joined = " ".join(runtime.command(vm(bios=Bios.ovmf)))
    assert f"{tmp_path}/vms/150/ovmf-vars.fd" in joined and "readonly=on" in joined
    assert str(tmp_path / "run") not in joined.split("unit=1")[1].split(" ")[0]


def test_stale_pidfile_is_cleaned_and_live_one_recognised(runtime):
    runtime.run_dir.mkdir(parents=True)
    pidfile = runtime.run_dir / "199.pid"
    import os

    pidfile.write_text(str(os.getpid()))
    assert runtime.is_running(199) is False and not pidfile.exists()

    fake = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)", "qemu-system-fake", "qmp-199.sock"])
    try:
        pidfile.write_text(str(fake.pid))
        assert runtime.is_running(199) is True
        assert runtime.running_vmids() == {199}
        assert runtime.is_running(200) is False
        stats = runtime.stats(199)
        assert stats["pid"] == fake.pid and stats["mem"] > 0
    finally:
        fake.kill()
        fake.wait()
    assert runtime.is_running(199) is False
