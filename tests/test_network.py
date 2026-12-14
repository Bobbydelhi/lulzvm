from conftest import post_ok, svc

BRIDGE = {"name": "lulzbr0", "address": "10.0.0.1/24", "interfaces": ["eth0"]}


def test_put_bridge_is_idempotent_and_validated(client):
    for _ in range(2):
        r = client.put("/api/network/bridges/lulzbr0", json=BRIDGE)
        assert r.status_code == 200 and r.json()["name"] == "lulzbr0"
    assert len(client.get("/api/network/bridges").json()) == 1
    assert client.put("/api/network/bridges/other", json=BRIDGE).status_code == 400
    assert client.put("/api/network/bridges/x", json={"name": "x", "address": "10.0.0.1"}).status_code == 200
    assert client.put("/api/network/bridges/y", json={"name": "y", "address": "bogus"}).status_code == 422
    assert client.put("/api/network/bridges/bad name", json={"name": "bad name"}).status_code == 422


def test_legacy_replace_all(client):
    r = client.post("/api/network/bridges", json={"bridges": [BRIDGE, {"name": "vmbr1"}]})
    assert r.json() == {"status": "ok", "count": 2}
    assert [b["name"] for b in client.get("/api/network/bridges").json()] == ["lulzbr0", "vmbr1"]


def test_delete_bridge_in_use_conflicts(client):
    client.put("/api/network/bridges/lulzbr0", json=BRIDGE)
    client.post("/api/vms", json={"vmid": 100, "name": "vm"})
    r = client.delete("/api/network/bridges/lulzbr0")
    assert r.status_code == 409 and "100" in r.json()["detail"]
    assert client.get("/api/network").json()[-1]["used_by"] == [100]
    client.delete("/api/vms/100")
    assert client.delete("/api/network/bridges/lulzbr0").status_code == 204
    assert client.delete("/api/network/bridges/lulzbr0").status_code == 404


def test_apply_logs_each_command_and_reconciles(client):
    svc(client).fake_net.links.clear()
    client.put("/api/network/bridges/lulzbr0", json=BRIDGE)
    task = post_ok(client, "/api/network/apply")
    assert task["type"] == "srvreload" and task["exitstatus"] == "OK"
    lines = [line["t"] for line in client.get(f"/api/tasks/{task['upid']}/log").json()["lines"]]
    assert "$ ip link add name lulzbr0 type bridge" in lines
    assert "$ ip link set eth0 master lulzbr0" in lines
    assert "$ ip addr replace 10.0.0.1/24 dev lulzbr0" in lines
    assert svc(client).fake_net.exists("lulzbr0")

    client.delete("/api/network/bridges/lulzbr0")
    task = post_ok(client, "/api/network/apply")
    lines = [line["t"] for line in client.get(f"/api/tasks/{task['upid']}/log").json()["lines"]]
    assert "$ ip link del lulzbr0" in lines
    assert not svc(client).fake_net.exists("lulzbr0")


def test_apply_reports_failing_commands(client):
    async def failing(*cmd):
        return 2, "RTNETLINK answers: Operation not permitted"

    svc(client).network.runner = failing
    client.put("/api/network/bridges/lulzbr0", json=BRIDGE)
    task = post_ok(client, "/api/network/apply")
    assert "failed" in task["exitstatus"]
    lines = client.get(f"/api/tasks/{task['upid']}/log").json()["lines"]
    assert any("Operation not permitted" in line["t"] for line in lines)


def test_corrupt_config_gives_readable_500(client):
    path = svc(client).network.config_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("bridges = [[[")
    r = client.get("/api/network/bridges")
    assert r.status_code == 500 and "network.toml" in r.json()["detail"]


def test_interfaces_exclude_bridges_and_virtual_devices(client):
    names = {i["name"] for i in client.get("/api/network/interfaces").json()}
    assert "lo" not in names and not any(n.startswith(("veth", "tap", "docker")) for n in names)
