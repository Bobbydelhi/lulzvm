from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from conftest import UPID, post_ok, put_iso, svc, wait_task


def create_vm(client, vmid=100, **extra):
    return client.post("/api/vms", json={"vmid": vmid, "name": f"vm{vmid}", **extra})


@pytest.mark.parametrize(
    "url", ["/api/vms", "/api/vms/", "/api/nodes", "/api/storage", "/api/storage/", "/api/containers"]
)
def test_list_routes_work_with_and_without_slash(client, url):
    r = client.get(url)
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/json")


def test_minimal_create_makes_disk_and_task(client):
    r = create_vm(client)
    assert r.status_code == 201
    vm = r.json()
    assert vm["status"] == "stopped" and vm["vnc_port"] is None and vm["bridge"] == "lulzbr0"
    disk = vm["hardware"]["disks"][0]
    assert disk["id"] == "virtio0" and disk["file"] == "vm-100-disk-0.qcow2"
    assert (Path(svc(client).storage.path("local")) / disk["file"]).exists()
    tasks = client.get("/api/tasks?vmid=100").json()
    assert [(t["type"], t["exitstatus"]) for t in tasks] == [("qmcreate", "OK")]


def test_create_validation(client):
    assert create_vm(client, cdrom="../../etc/passwd").status_code == 422
    assert create_vm(client, cdrom="missing.iso").status_code == 400
    assert client.post("/api/vms", json={"vmid": 100, "name": "bad name"}).status_code == 422
    assert client.post("/api/vms", json={"vmid": 100, "name": "a;b"}).status_code == 422
    assert client.post("/api/vms", json={"vmid": 99, "name": "low"}).status_code == 422
    assert create_vm(client, disks=[{"storage": "nope"}]).status_code == 400
    assert create_vm(client, memory_mb=32).json()["memory_mb"] == 32


def test_create_with_existing_iso_and_duplicate_id(client):
    put_iso(client)
    assert create_vm(client, cdrom="debian-12.iso").json()["cdrom"] == "debian-12.iso"
    assert create_vm(client).status_code == 409


def test_vmid_is_shared_with_containers(client):
    post_ok(client, "/api/containers", json={"ctid": 200, "name": "ct"})
    assert create_vm(client, vmid=200).status_code == 409
    assert client.get("/api/cluster/nextid").json() == {"vmid": 100}


def test_failed_create_reverts_disks(client):
    create_vm(client, vmid=101, disks=[{"size_gb": 1, "file": "taken.qcow2"}])
    disks = [{"size_gb": 1, "file": "fresh.qcow2"}, {"size_gb": 1, "file": "taken.qcow2"}]
    r = create_vm(client, vmid=102, disks=disks)
    assert r.status_code == 409
    assert not (svc(client).storage.path("local") / "fresh.qcow2").exists()


def test_lifecycle_start_stop(client):
    create_vm(client)
    r = client.post("/api/vms/100/start")
    assert r.status_code == 202
    upid = r.json()["upid"]
    assert UPID.match(upid) and ":qmstart:100:" in upid
    task = wait_task(client, upid)
    assert task["exitstatus"] == "OK" and task["endtime"] is not None
    log = client.get(f"/api/tasks/{upid}/log").json()
    assert log["lines"][-1]["t"] == "TASK OK"
    assert client.get("/api/vms/100").json()["status"] == "running"
    assert client.post("/api/vms/100/start").status_code == 409

    assert post_ok(client, "/api/vms/100/reboot")["type"] == "qmreboot"
    assert post_ok(client, "/api/vms/100/reset")["type"] == "qmreboot"
    assert post_ok(client, "/api/vms/100/shutdown")["type"] == "qmshutdown"
    assert client.get("/api/vms/100").json()["status"] == "stopped"
    assert client.post("/api/vms/100/shutdown").status_code == 409
    post_ok(client, "/api/vms/100/start")
    assert post_ok(client, "/api/vms/100/stop?force=true")["type"] == "qmstop"
    post_ok(client, "/api/vms/100/start")
    assert post_ok(client, "/api/vms/100/stop")["type"] == "qmshutdown"


def test_concurrent_starts_yield_one_202(client):
    create_vm(client)
    with ThreadPoolExecutor(4) as pool:
        codes = sorted(pool.map(lambda _: client.post("/api/vms/100/start").status_code, range(4)))
    assert codes == [202, 409, 409, 409]


def test_unknown_vm_is_404_json(client):
    for r in (client.get("/api/vms/999"), client.post("/api/vms/999/start"), client.delete("/api/vms/999")):
        assert r.status_code == 404
        assert "detail" in r.json()


@pytest.mark.parametrize("purge", [True, False])
def test_delete_purge(client, purge):
    create_vm(client)
    post_ok(client, "/api/vms/100/start")
    assert client.delete("/api/vms/100").status_code == 409
    post_ok(client, "/api/vms/100/stop?force=true")
    disk = svc(client).storage.path("local") / "vm-100-disk-0.qcow2"
    assert client.delete(f"/api/vms/100?purge={str(purge).lower()}").status_code == 204
    assert disk.exists() is (not purge)
    assert client.get("/api/vms/100").status_code == 404
    assert client.get("/api/tasks?vmid=100").json()[0]["type"] == "qmdestroy"


def test_hypervisor_failure_becomes_task_error_and_event(client):
    create_vm(client)
    svc(client).runtime.fail_next = "QEMU exploded"
    task = post_ok(client, "/api/vms/100/start")
    assert task["exitstatus"] == "QEMU exploded"
    log = client.get(f"/api/tasks/{task['upid']}/log").json()["lines"]
    assert log[-1]["t"] == "TASK ERROR: QEMU exploded"
    events = client.get("/api/events").json()["events"]
    assert any(e["pri"] == "error" and e["upid"] == task["upid"] for e in events)
    assert client.get("/api/vms/100").json()["status"] == "stopped"


def test_update_semantics(client):
    put_iso(client)
    create_vm(client, cdrom="debian-12.iso")
    r = client.put("/api/vms/100", json={"memory_mb": 1024, "cores": 2, "name": "renamed"})
    assert r.status_code == 200 and r.json()["memory_mb"] == 1024 and "pending_restart" not in r.json()
    assert client.put("/api/vms/100", json={"cdrom": None}).json()["cdrom"] is None
    assert client.put("/api/vms/100", json={"cdrom": "debian-12.iso"}).json()["cdrom"] == "debian-12.iso"
    assert client.put("/api/vms/100", json={"cdrom": ""}).json()["cdrom"] is None
    assert client.put("/api/vms/100", json={"name": "x"}).json()["cdrom"] is None
    assert client.put("/api/vms/100", json={"cdrom": "nope.iso"}).status_code == 400
    post_ok(client, "/api/vms/100/start")
    r = client.put("/api/vms/100", json={"memory_mb": 2048}).json()
    assert r["pending_restart"] is True
    assert "pending_restart" not in client.put("/api/vms/100", json={"description": "d"}).json()


def test_hardware_endpoints_require_stopped_vm(client):
    create_vm(client)
    disk = client.post("/api/vms/100/disks", json={"bus": "scsi", "size_gb": 2}).json()
    assert disk["id"] == "scsi0" and disk["file"] == "vm-100-disk-1.qcow2"
    assert client.post("/api/vms/100/disks/scsi0/resize", json={"size_gb": 1}).status_code == 400
    assert client.post("/api/vms/100/disks/scsi0/resize", json={"size_gb": 4}).json()["size_gb"] == 4
    svc(client).fake_net.links.update({"vmbr1", "vmbr2"})
    nic = client.post("/api/vms/100/nics", json={"model": "e1000", "bridge": "vmbr1", "vlan": 5}).json()
    assert nic["id"] == "net1"
    assert client.put("/api/vms/100/nics/net1", json={"bridge": "vmbr2"}).json()["mac"] == nic["mac"]
    post_ok(client, "/api/vms/100/start")
    assert client.post("/api/vms/100/disks", json={}).status_code == 409
    assert client.delete("/api/vms/100/nics/net1").status_code == 409
    post_ok(client, "/api/vms/100/stop?force=true")
    assert client.delete("/api/vms/100/nics/net1").status_code == 204
    path = svc(client).storage.path("local") / "vm-100-disk-1.qcow2"
    assert client.delete("/api/vms/100/disks/scsi0?delete_file=true").status_code == 204
    assert not path.exists()
    assert client.delete("/api/vms/100/disks/scsi0").status_code == 404


def test_status_endpoint(client):
    create_vm(client, cores=2)
    post_ok(client, "/api/vms/100/start")
    s = client.get("/api/vms/100/status").json()
    assert s["status"] == "running" and s["cpus"] == 2 and 0 <= s["cpu"] <= 1 and s["mem"] <= s["maxmem"]


def test_onboot_vms_start_with_the_app(make_app):
    from fastapi.testclient import TestClient

    app = make_app()
    with TestClient(app, headers={"X-Requested-With": "XMLHttpRequest"}) as c:
        create_vm(c, onboot=True)
    with TestClient(app, headers={"X-Requested-With": "XMLHttpRequest"}) as c:
        for _ in range(100):
            if c.get("/api/vms/100").json()["status"] == "running":
                break
            import time

            time.sleep(0.02)
        assert c.get("/api/vms/100").json()["status"] == "running"
