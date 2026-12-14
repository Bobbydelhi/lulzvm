"""Regression tests for adversarial input found while black-box testing the live server."""
import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from conftest import CSRF, iso_bytes, svc


@pytest.mark.parametrize("name", [
    "../../evil.iso", "/etc/x.iso", "..\\evil.iso", ".hidden.iso", "x" * 300 + ".iso",
])
def test_upload_with_malicious_name_is_400_and_leaves_no_stuck_task(client, name):
    r = client.post("/api/storage/upload-iso", files={"file": (name, iso_bytes())})
    assert r.status_code == 400 and "detail" in r.json()
    assert client.get("/api/tasks?source=active").json() == []
    assert not any(p.name.startswith(".") for p in svc(client).storage.iso_dir().iterdir())


def test_upload_unicode_name_roundtrips(client):
    r = client.post("/api/storage/upload-iso", files={"file": ("ñandú.iso", iso_bytes())})
    assert r.status_code == 201
    assert "ñandú.iso" in client.get("/api/storage/isos").json()
    upid = client.get("/api/tasks?limit=1").json()[0]["upid"]
    assert "/" not in upid and client.get(f"/api/tasks/{upid}/status").json()["exitstatus"] == "OK"


def test_upload_concurrent_same_name_is_409(client):
    tm = svc(client).tasks
    tm._begin("imgupload", "local:dup.iso")
    r = client.post("/api/storage/upload-iso", files={"file": ("dup.iso", iso_bytes())})
    assert r.status_code == 409


def test_non_ascii_api_key_is_401_not_500(make_app):
    with TestClient(make_app(api_key="s3cret")) as c:
        r = c.get("/api/vms", headers={"X-API-Key": "s3cretñ".encode()})
        assert r.status_code == 401


def test_replace_bridges_rejects_duplicate_names(client):
    r = client.post("/api/network/bridges", json={"bridges": [{"name": "d"}, {"name": "d"}]})
    assert r.status_code == 422
    assert client.get("/api/network/bridges").json() == []


def test_too_many_disks_is_422(client):
    r = client.post("/api/vms", json={"vmid": 100, "name": "x", "disks": [{}] * 65})
    assert r.status_code == 422


def test_disk_creation_os_error_is_a_clean_task_failure(make_app):
    app = make_app()

    async def boom(path, fmt, size_gb):
        raise OSError(27, "File too large")

    app.state.svc.storage.imager = boom
    with TestClient(app, headers=CSRF) as c:
        r = c.post("/api/vms", json={"vmid": 100, "name": "x", "disks": [{"size_gb": 1}]})
        assert r.status_code == 500 and "File too large" in r.json()["detail"]
        assert c.get("/api/vms").json() == []
        assert c.get("/api/tasks?errors=true").json()[0]["exitstatus"].startswith("Cannot create")


def test_unhandled_error_is_json_500_and_connection_stays_usable(make_app):
    app = make_app()

    async def boom():
        raise RuntimeError("secret internals")

    app.router.routes.insert(0, APIRoute("/api/boom", boom))

    with TestClient(app, raise_server_exceptions=False) as c:
        r = c.get("/api/boom")
        assert r.status_code == 500 and r.json() == {"detail": "Internal server error"}
        assert "secret" not in r.text and r.headers["content-type"] == "application/json"
        assert r.headers["cache-control"] == "no-store"
        assert c.get("/api/health").status_code == 200


def test_malformed_requests_always_answer_json(client):
    for kwargs in (
        {"content": "{bad", "headers": {"content-type": "application/json"}},
        {"content": "vmid=1", "headers": {"content-type": "text/plain"}},
        {"json": [1, 2]},
        {"json": {"vmid": 10**12, "name": "x"}},
    ):
        r = client.post("/api/vms", **kwargs)
        assert r.status_code == 422 and "detail" in r.json()
        assert r.headers["content-type"].startswith("application/json")
