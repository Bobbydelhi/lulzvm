import re

from conftest import post_ok

REQUIRED = {"id", "type", "status", "maxmem", "maxdisk", "uptime", "cpu"}


def test_cluster_resources_shape_and_invariants(seeded):
    items = seeded.get("/api/cluster/resources").json()
    by_type = {}
    for item in items:
        by_type.setdefault(item["type"], []).append(item)
        if item["type"] != "storage":
            assert REQUIRED <= item.keys(), item
            assert 0 <= item["cpu"] <= 1 and item["mem"] <= item["maxmem"]
    assert {k: len(v) for k, v in by_type.items()} == {"node": 1, "qemu": 3, "lxc": 2, "storage": 1}
    assert {i["id"] for i in by_type["qemu"]} == {"qemu/100", "qemu/101", "qemu/102"}
    stopped = next(i for i in by_type["qemu"] if i["status"] == "stopped")
    assert (stopped["cpu"], stopped["mem"], stopped["uptime"]) == (0, 0, 0)
    assert by_type["storage"][0]["id"] == "storage/lulzvm/local"
    assert [i["type"] for i in seeded.get("/api/cluster/resources?type=lxc").json()] == ["lxc", "lxc"]
    assert seeded.get("/api/cluster/resources?type=bogus").status_code == 422


def test_seed_is_realistic_and_usable(seeded):
    assert seeded.get("/api/cluster/nextid").json() == {"vmid": 103}
    assert seeded.get("/api/storage/isos").json() == ["debian-12.iso", "ubuntu-24.04.iso"]
    assert post_ok(seeded, "/api/vms/102/start")["exitstatus"] == "OK"
    assert len(seeded.get("/api/tasks").json()) >= 4


def test_node_status_and_version(client):
    s = client.get("/api/node/status").json()
    assert s["node"] == "lulzvm" and s["cpuinfo"]["cpus"] >= 1 and s["version"] == "3.0.0"
    assert s["memory"]["used"] + s["memory"]["free"] <= s["memory"]["total"] + 1
    assert set(s) >= {"uptime", "cpu", "loadavg", "swap", "rootfs", "kversion", "qemu", "hypervisor_mode"}
    v = client.get("/api/version").json()
    assert v["version"] == "3.0.0" and re.match(r"QEMU", v["qemu"]) and v["lxc_available"] is True


def test_legacy_node_stats_keep_their_units(client):
    n = client.get("/api/nodes/").json()
    assert 0 <= n["mem_percent"] <= 100 and n["mem_used_gb"] <= n["mem_total_gb"]
    assert n["hypervisor_mode"] in ("kvm", "tcg") and len(n["load_avg"]) == 3


def test_state_changes_outside_tasks_emit_events(client):
    client.post("/api/vms", json={"vmid": 100, "name": "vm"})
    post_ok(client, "/api/vms/100/start")
    client.get("/api/cluster/resources")
    client.app.state.svc.runtime.running.clear()
    client.get("/api/cluster/resources")
    assert client.get("/api/events").json()["events"][-1]["msg"] == "VM 100 is now stopped"


def test_rrd_rings(client):
    import asyncio

    client.post("/api/vms", json={"vmid": 100, "name": "vm"})
    client.portal.call(client.app.state.svc.resources.sample)
    assert client.get("/api/vms/100/rrd").json()["interval"] == 10
    node = client.get("/api/node/rrd").json()
    assert node["data"] and set(node["data"][0]) == {"t", "cpu", "mem", "maxmem"}
    assert client.get("/api/vms/999/rrd").status_code == 404
