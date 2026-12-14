"""Production readiness: bind policy, proxy headers, logging, readiness probe, request limits, recovery."""
import asyncio
import json
import logging
import os
import time

import pytest
from fastapi.testclient import TestClient

from app import readiness
from app.config import Settings
from app.logging_setup import JsonFormatter
from app.recovery import reconcile
from app.storage_repo import atomic_write
from conftest import CSRF, iso_bytes, svc
from lulzvm import server
from lulzvm.server import check_bind_policy, is_loopback, uvicorn_options


@pytest.mark.parametrize("host", ["127.0.0.1", "127.1.2.3", "::1", "[::1]", "localhost"])
def test_loopback_hosts(host):
    assert is_loopback(host)


@pytest.mark.parametrize("host", ["0.0.0.0", "::", "192.168.1.5", "example.org"])
def test_non_loopback_hosts(host):
    assert not is_loopback(host)


def test_bind_policy_refuses_public_listener_without_key():
    with pytest.raises(SystemExit) as exc:
        check_bind_policy(Settings(host="0.0.0.0"))
    assert "LULZVM_API_KEY" in str(exc.value.code)


def test_bind_policy_allows_loopback_or_key():
    assert check_bind_policy(Settings(host="127.0.0.1")) == []
    assert check_bind_policy(Settings(host="0.0.0.0", api_key="k")) == []


def test_bind_policy_override_warns_loudly():
    (warning,) = check_bind_policy(Settings(host="0.0.0.0", allow_no_auth=True))
    assert "WITHOUT authentication" in warning


def test_default_host_is_loopback():
    assert Settings().host == "127.0.0.1"


def test_forwarded_headers_are_ignored_unless_proxies_are_configured():
    assert uvicorn_options(Settings())["proxy_headers"] is False
    opts = uvicorn_options(Settings(trusted_proxies="10.0.0.0/8, 127.0.0.1"))
    assert opts["proxy_headers"] is True and opts["forwarded_allow_ips"] == "10.0.0.0/8, 127.0.0.1"
    assert opts["log_config"] is None


def test_main_refuses_to_start_unauthenticated_on_public_interface(monkeypatch):
    started = []
    monkeypatch.setenv("LULZVM_HOST", "0.0.0.0")
    monkeypatch.delenv("LULZVM_API_KEY", raising=False)
    monkeypatch.setattr("uvicorn.run", lambda *a, **k: started.append(k))
    assert server.main() == 2 and started == []


def test_main_rejects_invalid_configuration(monkeypatch, capsys):
    monkeypatch.setenv("LULZVM_PORT", "99999")
    assert server.main() == 2
    assert "Invalid configuration" in capsys.readouterr().err


def test_main_starts_uvicorn_with_settings(monkeypatch, tmp_path):
    started = []
    monkeypatch.setenv("LULZVM_DEV_FAKE", "1")
    monkeypatch.setenv("LULZVM_PORT", "9123")
    monkeypatch.setenv("LULZVM_CONFIG_DIR", str(tmp_path / "c"))
    monkeypatch.setenv("LULZVM_DATA_DIR", str(tmp_path / "d"))
    monkeypatch.setattr("uvicorn.run", lambda app, **k: started.append((app, k)))
    assert server.main() == 0
    (app, kwargs), = started
    assert kwargs["host"] == "127.0.0.1" and kwargs["port"] == 9123 and app.title == "lulzVM"


def test_json_log_format():
    record = logging.LogRecord("lulzvm.x", logging.WARNING, __file__, 1, "hello %s", ("world",), None)
    entry = json.loads(JsonFormatter().format(record))
    assert entry["message"] == "hello world" and entry["level"] == "WARNING" and entry["logger"] == "lulzvm.x"
    assert "ts" in entry


def test_docs_are_off_by_default_and_opt_in(make_app):
    with TestClient(make_app()) as c:
        assert c.get("/docs").status_code == 404
        assert c.get("/openapi.json").status_code == 404
    with TestClient(make_app(enable_docs=True)) as c:
        assert c.get("/docs").status_code == 200
        assert c.get("/openapi.json").status_code == 200


def wait_ready(client: TestClient):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        r = client.get("/api/ready")
        if r.status_code == 200:
            return r
        time.sleep(0.02)
    return r


def test_ready_is_public_and_leaks_no_paths(make_app):
    with TestClient(make_app(api_key="k")) as c:
        r = wait_ready(c)
        assert r.status_code == 200 and r.json()["status"] == "ready"
        assert set(r.json()["checks"]) == {"config_dir", "data_dir", "run_dir", "startup"}
        assert "/" not in r.text
        assert c.get("/api/health").json() == {"status": "ok"}


def test_ready_fails_when_a_required_directory_is_unusable(make_app, tmp_path):
    app = make_app()
    with TestClient(app) as c:
        assert wait_ready(c).status_code == 200
        app.state.settings.data_dir = tmp_path / "missing"
        r = c.get("/api/ready")
        assert r.status_code == 503 and r.json()["checks"]["data_dir"]["ok"] is False


def test_readiness_checks_host_tools(tmp_path, monkeypatch):
    for name in ("c", "d", "r"):
        (tmp_path / name).mkdir()
    settings = Settings(config_dir=tmp_path / "c", data_dir=tmp_path / "d", run_dir=tmp_path / "r")
    monkeypatch.setattr(readiness.shutil, "which", lambda tool: None if tool == "qemu-img" else f"/bin/{tool}")
    monkeypatch.setattr(readiness.os, "access", lambda path, mode: str(path) != "/dev/kvm")
    checks = readiness.run_checks(settings)
    assert checks["qemu-img"] == {"ok": False, "required": True}
    assert checks["kvm"] == {"ok": False, "required": False}
    assert checks["ip"]["ok"] and checks["lxc"] == {"ok": True, "required": False}


def test_json_body_over_limit_is_413(make_app):
    with TestClient(make_app(max_body_bytes=2048), headers=CSRF) as c:
        big = {"vmid": 100, "name": "x", "description": "d" * 4096}
        assert c.post("/api/vms", json=big).status_code == 413
        assert c.post("/api/vms", json={"vmid": 100, "name": "x"}).status_code == 201

        def chunks():
            yield b'{"vmid": 101, "name": "y", "description": "'
            yield b"d" * 4096
            yield b'"}'

        r = c.post("/api/vms", content=chunks(), headers={"Content-Type": "application/json"})
        assert r.status_code == 413 and r.json() == {"detail": "Request body too large."}
        assert "x-content-type-options" in r.headers


def test_iso_upload_is_not_subject_to_json_limit(make_app):
    with TestClient(make_app(max_body_bytes=2048), headers=CSRF) as c:
        r = c.post("/api/storage/upload-iso", files={"file": ("big.iso", iso_bytes(64 * 1024))})
        assert r.status_code == 201


def test_vm_with_unknown_bridge_is_rejected_when_saved(client):
    r = client.post("/api/vms", json={"vmid": 100, "name": "x", "nics": [{"bridge": "nope0"}]})
    assert r.status_code == 400 and "nope0" in r.json()["detail"]
    assert client.get("/api/vms").json() == []


def test_unknown_bridge_is_rejected_on_update_and_nic_changes(client):
    assert client.post("/api/vms", json={"vmid": 100, "name": "x"}).status_code == 201
    assert client.put("/api/vms/100", json={"bridge": "nope0"}).status_code == 400
    assert client.post("/api/vms/100/nics", json={"bridge": "nope0"}).status_code == 400
    assert client.put("/api/vms/100/nics/net0", json={"bridge": "nope0"}).status_code == 400
    assert client.get("/api/vms/100").json()["bridge"] == "lulzbr0"


def test_bridge_saved_but_not_yet_applied_is_accepted(client):
    client.put("/api/network/bridges/vmbr9", json={"name": "vmbr9"})
    assert client.post("/api/vms", json={"vmid": 100, "name": "x", "bridge": "vmbr9"}).status_code == 201


def test_reconcile_applies_saved_bridges(client):
    s = svc(client)
    client.put("/api/network/bridges/vmbr7", json={"name": "vmbr7"})
    assert not s.fake_net.exists("vmbr7")
    asyncio.run(reconcile(s))
    assert s.fake_net.exists("vmbr7")
    assert client.get("/api/tasks?limit=1").json()[0]["type"] == "srvreload"


def test_reconcile_survives_a_failing_network_apply(client, caplog):
    s = svc(client)

    async def failing(*cmd):
        return 1, "boom"

    s.network.runner = failing
    client.put("/api/network/bridges/vmbr7", json={"name": "vmbr7"})
    asyncio.run(reconcile(s))
    assert "Applying the saved network configuration failed" in caplog.text


def test_shutdown_marks_running_tasks_interrupted(client):
    s = svc(client)

    async def scenario() -> dict:
        async def slow(log):
            await asyncio.sleep(60)

        upid = s.tasks.start("qmstart", "100", slow)
        await asyncio.sleep(0)
        await s.tasks.shutdown()
        return s.tasks.get(upid)

    task = asyncio.run(scenario())
    assert task["status"] == "stopped" and task["exitstatus"] == "interrupted by service shutdown"


def test_atomic_write_replaces_file_and_leaves_no_temp_files(tmp_path):
    target = tmp_path / "x.toml"
    atomic_write(target, b"one")
    atomic_write(target, b"two")
    assert target.read_bytes() == b"two" and [p.name for p in tmp_path.iterdir()] == ["x.toml"]


def test_atomic_write_failure_keeps_the_old_content(tmp_path, monkeypatch):
    target = tmp_path / "x.toml"
    atomic_write(target, b"old")

    def broken(*_):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr("app.storage_repo.os.replace", broken)
    with pytest.raises(OSError):
        atomic_write(target, b"new")
    assert target.read_bytes() == b"old" and [p.name for p in tmp_path.iterdir()] == ["x.toml"]


def test_atomic_write_syncs_the_directory(tmp_path, monkeypatch):
    synced = []
    real = os.fsync
    monkeypatch.setattr("app.storage_repo.os.fsync", lambda fd: (synced.append(fd), real(fd)))
    atomic_write(tmp_path / "x.toml", b"1")
    assert len(synced) == 2
