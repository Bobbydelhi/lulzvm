import re
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from app import dev_fake  # noqa: E402
from app.config import Settings  # noqa: E402
from main import create_app  # noqa: E402

CSRF = {"X-Requested-With": "XMLHttpRequest"}
UPID = re.compile(r"^UPID:[^:]+:[0-9A-F]{8}:[0-9A-F]{8}:[0-9A-F]{8}:[a-z]+:[^:]+:root@pam:$")


@pytest.fixture
def anyio_backend():
    return "asyncio"


def iso_bytes(size: int = 64 * 1024) -> bytes:
    data = bytearray(size)
    data[32769:32774] = b"CD001"
    return bytes(data)


@pytest.fixture
def make_app(tmp_path, monkeypatch):
    """App factory on a throw-away directory tree with the fake hypervisor and no latency."""
    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("<title>lulzVM</title>")

    def factory(seed: bool = False, **overrides):
        if not seed:
            async def no_seed(_svc):
                return

            monkeypatch.setattr(dev_fake, "seed", no_seed)
        settings = Settings(
            dev_fake=True, config_dir=tmp_path / "c", data_dir=tmp_path / "d", run_dir=tmp_path / "r",
            lxc_dir=tmp_path / "lxc", static_dir=static, **overrides,
        )
        app = create_app(settings)
        app.state.svc.runtime.delay = app.state.svc.lxc.delay = (0, 0)
        app.state.svc.fake_net.links.add("lulzbr0")
        return app

    return factory


@pytest.fixture
def client(make_app):
    with TestClient(make_app(), headers=CSRF) as c:
        c.app = c.app
        yield c


@pytest.fixture
def seeded(make_app):
    with TestClient(make_app(seed=True), headers=CSRF) as c:
        yield c


def wait_task(client: TestClient, upid: str, timeout: float = 5) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        task = client.get(f"/api/tasks/{upid}/status").json()
        if task["status"] == "stopped":
            return task
        time.sleep(0.01)
    raise AssertionError(f"task {upid} did not finish")


def post_ok(client: TestClient, url: str, **kwargs) -> dict:
    """POST an operation that answers 202+upid, wait for it, return the finished task."""
    r = client.post(url, **kwargs)
    assert r.status_code == 202, r.text
    assert UPID.match(r.json()["upid"])
    return wait_task(client, r.json()["upid"])


def put_iso(client: TestClient, name: str = "debian-12.iso") -> None:
    r = client.post("/api/storage/upload-iso", files={"file": (name, iso_bytes())})
    assert r.status_code == 201, r.text


def svc(client: TestClient):
    return client.app.state.svc
