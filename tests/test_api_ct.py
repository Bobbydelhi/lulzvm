from conftest import post_ok, wait_task


def create_ct(client, ctid=200, **extra):
    return post_ok(client, "/api/containers", json={"ctid": ctid, "name": f"ct{ctid}", **extra})


def test_templates_map_to_lxc_download_releases(client):
    templates = {t["template"]: t for t in client.get("/api/containers/templates").json()}
    assert templates["debian-12-standard"]["release"] == "bookworm"
    assert templates["ubuntu-24.04-standard"]["release"] == "noble"
    assert templates["alpine-3.20"]["dist"] == "alpine"


def test_create_is_a_task_and_ct_appears_afterwards(client):
    r = client.post("/api/containers", json={"ctid": 200, "name": "ct-dns", "ip_cidr": "10.0.0.5/24"})
    assert r.status_code == 202
    assert wait_task(client, r.json()["upid"])["type"] == "vzcreate"
    ct = client.get("/api/containers/200").json()
    assert ct["status"] == "stopped" and ct["runtime"] == "lxc" and ct["ip_cidr"] == "10.0.0.5/24"
    assert client.get("/api/containers/").json()[0]["ctid"] == 200


def test_create_validation(client):
    assert client.post("/api/containers", json={"ctid": 200, "name": "a b"}).status_code == 422
    assert client.post("/api/containers", json={"ctid": 200, "name": "x", "ip_cidr": "nonsense"}).status_code == 422
    assert client.post("/api/containers", json={"ctid": 200, "name": "x", "template": "arch"}).status_code == 400
    create_ct(client)
    assert client.post("/api/containers", json={"ctid": 200, "name": "dup"}).status_code == 409
    client.post("/api/vms", json={"vmid": 300, "name": "vm"})
    assert client.post("/api/containers", json={"ctid": 300, "name": "dup"}).status_code == 409


def test_lifecycle_and_delete(client):
    create_ct(client)
    assert post_ok(client, "/api/containers/200/start")["type"] == "vzstart"
    assert client.get("/api/containers/200").json()["status"] == "running"
    assert client.post("/api/containers/200/start").status_code == 409
    assert client.delete("/api/containers/200").status_code == 409
    assert client.put("/api/containers/200", json={"cores": 2}).status_code == 409
    assert post_ok(client, "/api/containers/200/reboot")["type"] == "vzreboot"
    assert post_ok(client, "/api/containers/200/shutdown")["type"] == "vzshutdown"
    assert client.post("/api/containers/200/stop").status_code == 409
    post_ok(client, "/api/containers/200/start")
    assert post_ok(client, "/api/containers/200/stop")["type"] == "vzstop"
    assert client.put("/api/containers/200", json={"cores": 2, "description": "dns"}).json()["cores"] == 2
    r = client.delete("/api/containers/200")
    assert r.status_code == 202
    wait_task(client, r.json()["upid"])
    assert client.get("/api/containers/200").status_code == 404


def test_create_rejects_nonexistent_bridge(client):
    r = client.post("/api/containers", json={"ctid": 200, "name": "ct200", "bridge": "nosuchbr0"})
    assert r.status_code == 400
    assert client.get("/api/containers/200").status_code == 404


def test_update_rejects_nonexistent_bridge(client):
    create_ct(client)
    r = client.put("/api/containers/200", json={"bridge": "nosuchbr0"})
    assert r.status_code == 400
    assert client.get("/api/containers/200").json()["bridge"] == "lulzbr0"


def test_unknown_ct_is_404(client):
    assert client.get("/api/containers/999").status_code == 404
    assert client.post("/api/containers/999/start").status_code == 404


def test_container_config_patch_keeps_template_keys():
    from app.models import Container
    from app.runtime.lxc import patch_config

    original = (
        "lxc.arch = amd64\nlxc.include = /usr/share/lxc/config/common.conf\n"
        "lxc.uts.name = 200\nlxc.net.0.type = empty\n"
    )
    ct = Container(ctid=200, name="web", memory_mb=512, cores=2, bridge="vmbr0", ip_cidr="10.0.0.2/24", autostart=True)
    out = patch_config(original, ct)
    assert "lxc.arch = amd64" in out and "common.conf" in out
    assert out.count("lxc.uts.name") == 1 and out.count("lxc.net.0.type") == 1
    assert "lxc.cgroup2.cpu.max = 200000 100000" in out
    assert "lxc.net.0.ipv4.address = 10.0.0.2/24" in out and "lxc.start.auto = 1" in out
    assert patch_config(out, ct) == out
