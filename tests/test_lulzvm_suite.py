"""Comprehensive automated test suite for lulzVM v2.0 backend & security."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import time
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest

_BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

try:
    import fastapi as _fastapi  # noqa: F401
except ImportError:
    _pyenv_versions = Path(os.environ.get("PYENV_ROOT", "/opt/pyenv")) / "versions"
    if _pyenv_versions.is_dir():
        for _site in sorted(
            _pyenv_versions.glob("3.12*/lib/python3.12/site-packages"),
            reverse=True,
        ):
            if str(_site) not in sys.path:
                sys.path.append(str(_site))

from app.api.dependencies import get_vm_service, reset_dependency_caches
from app.core.guard import (
    resolve_safe_path,
    select_websocket_subprotocol,
    validate_iso_magic_bytes,
    verify_websocket_api_key,
)
from app.domain.models import (
    BiosType,
    BootConfig,
    DiskBus,
    DiskConfig,
    MachineType,
    NICConfig,
    NICModel,
    VirtualMachine,
    VMHardware,
    VMOptions,
)
from app.infrastructure.persistence.toml_repository import TomlVMRepository
from app.infrastructure.qemu.qemu_adapter import QemuAdapter
from app.ports.hypervisor import IHypervisor
from app.services.vm_service import VMService
from main import create_app


@dataclass
class ASGIResponse:
    """Lightweight HTTP response returned by the native asyncio ASGI helper."""

    status_code: int
    headers: dict[str, str]
    content: bytes

    @property
    def text(self) -> str:
        return self.content.decode("utf-8", errors="replace")

    def json(self) -> Any:
        return json.loads(self.content.decode("utf-8"))


class ASGITestClient:
    """Native asyncio ASGI client operating directly on FastAPI/Starlette without httpx."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def _arequest(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
        body: bytes | None = None,
    ) -> ASGIResponse:
        path, _, query = url.partition("?")
        raw_headers: list[tuple[bytes, bytes]] = [
            (b"host", b"testserver"),
        ]

        payload = b""
        if json_body is not None:
            payload = json.dumps(json_body).encode("utf-8")
            raw_headers.append((b"content-type", b"application/json"))
        elif body is not None:
            payload = body

        if headers:
            for k, v in headers.items():
                raw_headers.append((k.lower().encode("latin-1"), v.encode("latin-1")))

        if payload and not any(k == b"content-length" for k, _ in raw_headers):
            raw_headers.append((b"content-length", str(len(payload)).encode("latin-1")))

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": method.upper(),
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("latin-1"),
            "query_string": query.encode("latin-1"),
            "root_path": "",
            "headers": raw_headers,
            "client": ("127.0.0.1", 54321),
            "server": ("testserver", 8006),
        }

        request_sent = False
        response_done = asyncio.Event()
        response_status = 500
        response_headers: dict[str, str] = {}
        chunks: list[bytes] = []

        async def receive() -> dict[str, Any]:
            nonlocal request_sent
            if not request_sent:
                request_sent = True
                return {"type": "http.request", "body": payload, "more_body": False}
            await response_done.wait()
            return {"type": "http.disconnect"}

        async def send(message: dict[str, Any]) -> None:
            nonlocal response_status, response_headers
            if message["type"] == "http.response.start":
                response_status = int(message["status"])
                response_headers = {
                    k.decode("latin-1").lower(): v.decode("latin-1")
                    for k, v in message.get("headers", [])
                }
            elif message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))
                if not message.get("more_body", False):
                    response_done.set()

        await self.app(scope, receive, send)
        return ASGIResponse(
            status_code=response_status,
            headers=response_headers,
            content=b"".join(chunks),
        )

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
        body: bytes | None = None,
    ) -> ASGIResponse:
        return asyncio.run(
            self._arequest(
                method,
                url,
                headers=headers,
                json_body=json_body,
                body=body,
            )
        )

    def get(self, url: str, *, headers: dict[str, str] | None = None) -> ASGIResponse:
        return self.request("GET", url, headers=headers)

    def post(
        self,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
        body: bytes | None = None,
    ) -> ASGIResponse:
        return self.request("POST", url, headers=headers, json_body=json_body, body=body)

    def put(
        self,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
    ) -> ASGIResponse:
        return self.request("PUT", url, headers=headers, json_body=json_body)

    def delete(self, url: str, *, headers: dict[str, str] | None = None) -> ASGIResponse:
        return self.request("DELETE", url, headers=headers)


def build_multipart_upload(
    field_name: str,
    filename: str,
    data: bytes,
    content_type: str = "application/octet-stream",
) -> tuple[bytes, str]:
    """Encode a single-file multipart/form-data payload without external libraries."""
    boundary = f"----lulzvm-{uuid.uuid4().hex}"
    parts = [
        f"--{boundary}\r\n".encode(),
        (
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode(),
        data,
        f"\r\n--{boundary}--\r\n".encode(),
    ]
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def make_valid_iso_bytes(extra_bytes: int = 4096) -> bytes:
    """Create a valid ISO-9660 primary volume descriptor payload (CD001 at 0x8001)."""
    pvd_sector = 16 * 2048
    buf = bytearray(pvd_sector + 2048 + extra_bytes)
    buf[pvd_sector : pvd_sector + 7] = b"\x01CD001\x01"
    return bytes(buf)


class FakeHypervisor(IHypervisor):
    """In-memory hypervisor stub for deterministic VM lifecycle API tests."""

    def __init__(self) -> None:
        self.running: set[int] = set()
        self.resets: list[int] = []

    async def start_vm(self, vm: VirtualMachine) -> None:
        if vm.vmid in self.running:
            raise RuntimeError(f"VM {vm.vmid} is already running")
        self.running.add(vm.vmid)

    async def stop_vm(self, vm: VirtualMachine, force: bool = False) -> None:
        self.running.discard(vm.vmid)

    async def reset_vm(self, vm: VirtualMachine) -> None:
        if vm.vmid not in self.running:
            raise RuntimeError(f"VM {vm.vmid} is not running")
        self.resets.append(vm.vmid)

    async def get_vm_stats(self, vm: VirtualMachine) -> dict[str, object]:
        return {"status": "running" if vm.vmid in self.running else "stopped"}

    def is_running(self, vmid: int) -> bool:
        return vmid in self.running

    def get_running_vmids(self) -> set[int]:
        return set(self.running)


class _DummyWebSocket:
    def __init__(self, headers: dict[str, str]) -> None:
        self.headers = {k.lower(): v for k, v in headers.items()}


@pytest.fixture
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """Isolate all lulzVM runtime directories inside a temporary directory."""
    monkeypatch.setenv("LULZVM_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("LULZVM_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("LULZVM_IMAGES_DIR", str(tmp_path / "images"))
    monkeypatch.setenv("LULZVM_RUN_DIR", str(tmp_path / "run"))
    monkeypatch.setenv("LULZVM_LOG_DIR", str(tmp_path / "log"))
    monkeypatch.setenv("LULZVM_LXC_DIR", str(tmp_path / "lxc"))
    monkeypatch.setenv("LULZVM_API_KEY", "")
    monkeypatch.setenv("LULZVM_AUTH_REQUIRED", "false")
    monkeypatch.setenv("LULZVM_STRICT_HYPERVISOR", "false")
    monkeypatch.setenv("LULZVM_RATE_LIMIT_PER_MINUTE", "2000")
    reset_dependency_caches()
    yield tmp_path
    reset_dependency_caches()


@pytest.fixture
def client(isolated_env: Path) -> ASGITestClient:
    app = create_app()
    return ASGITestClient(app)


# ---------------------------------------------------------------------------
# 1. Health, Static Index & Security Headers
# ---------------------------------------------------------------------------


def test_health_and_security_headers(client: ASGITestClient) -> None:
    res = client.get("/api/health")
    assert res.status_code == 200
    assert res.json() == {"status": "ok"}
    assert res.headers.get("x-content-type-options") == "nosniff"
    assert res.headers.get("x-frame-options") == "DENY"
    assert "content-security-policy" in res.headers
    assert res.headers.get("cache-control") == "no-store"


def test_static_frontend_served(client: ASGITestClient) -> None:
    res = client.get("/")
    assert res.status_code == 200
    assert '<script type="module" src="/app.js"></script>' in res.text


# ---------------------------------------------------------------------------
# 2. Auth Status, API Key (401/503) & CSRF Guard (403)
# ---------------------------------------------------------------------------


def test_auth_lan_csrf_mode_and_csrf_protection(client: ASGITestClient) -> None:
    status_res = client.get("/api/auth/status")
    assert status_res.status_code == 200
    assert status_res.json() == {
        "auth_required": False,
        "authenticated": True,
        "mode": "lan_csrf",
    }

    # Mutating call without X-Requested-With in LAN mode must fail with 403
    no_csrf = client.post(
        "/api/vms/",
        json_body={"vmid": 101, "name": "no-csrf-vm", "memory_mb": 256, "cores": 1},
    )
    assert no_csrf.status_code == 403

    # Mutating call with X-Requested-With succeeds
    with_csrf = client.post(
        "/api/vms/",
        headers={"X-Requested-With": "XMLHttpRequest"},
        json_body={"vmid": 101, "name": "csrf-vm", "memory_mb": 256, "cores": 1},
    )
    assert with_csrf.status_code == 201


def test_auth_api_key_enforcement_401_and_bearer(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret = "test-lulzvm-token-999"
    monkeypatch.setenv("LULZVM_API_KEY", secret)
    monkeypatch.setenv("LULZVM_AUTH_REQUIRED", "true")
    reset_dependency_caches()

    app = create_app()
    c = ASGITestClient(app)

    # Health remains accessible without API key
    assert c.get("/api/health").status_code == 200

    # Auth status without credentials reports unauthenticated api_key mode
    st_unauth = c.get("/api/auth/status")
    assert st_unauth.status_code == 200
    assert st_unauth.json() == {
        "auth_required": True,
        "authenticated": False,
        "mode": "api_key",
    }

    # Protected endpoints return 401 when key is missing or wrong
    assert c.get("/api/vms/").status_code == 401
    assert c.get("/api/vms/", headers={"X-API-Key": "wrong-key"}).status_code == 401

    # Valid X-API-Key succeeds
    st_auth = c.get("/api/auth/status", headers={"X-API-Key": secret})
    assert st_auth.json() == {
        "auth_required": True,
        "authenticated": True,
        "mode": "api_key",
    }
    assert c.get("/api/vms/", headers={"X-API-Key": secret}).status_code == 200

    # Valid Bearer token succeeds even on mutating endpoint without X-Requested-With
    created = c.post(
        "/api/vms/",
        headers={"Authorization": f"Bearer {secret}"},
        json_body={"vmid": 102, "name": "auth-vm", "memory_mb": 512, "cores": 1},
    )
    assert created.status_code == 201

    # WebSocket token & subprotocol checks
    ws_valid = _DummyWebSocket({"sec-websocket-protocol": f"binary, bearer.{secret}"})
    ws_bad = _DummyWebSocket({"sec-websocket-protocol": "binary, bearer.invalid"})
    assert verify_websocket_api_key(ws_valid) is True  # type: ignore[arg-type]
    assert verify_websocket_api_key(ws_bad) is False  # type: ignore[arg-type]
    assert select_websocket_subprotocol(ws_valid) == "binary"  # type: ignore[arg-type]
    assert select_websocket_subprotocol(_DummyWebSocket({"sec-websocket-protocol": f"bearer.{secret}"})) is None  # type: ignore[arg-type]


def test_auth_required_without_api_key_returns_503(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LULZVM_AUTH_REQUIRED", "true")
    monkeypatch.setenv("LULZVM_API_KEY", "")
    reset_dependency_caches()

    app = create_app()
    c = ASGITestClient(app)

    status_res = c.get("/api/auth/status")
    assert status_res.status_code == 200
    assert status_res.json()["auth_required"] is True
    assert status_res.json()["authenticated"] is False

    res = c.get("/api/vms/")
    assert res.status_code == 503


# ---------------------------------------------------------------------------
# 3. VM CRUD, State Transitions & memory_mb=32 Validation
# ---------------------------------------------------------------------------


def test_vm_crud_memory_32_and_lifecycle_states(isolated_env: Path) -> None:
    app = create_app()
    repo = TomlVMRepository(config_dir=isolated_env / "config" / "vms")
    fake_hv = FakeHypervisor()
    service = VMService(hypervisor=fake_hv, repository=repo)
    app.dependency_overrides[get_vm_service] = lambda: service

    c = ASGITestClient(app)
    csrf = {"X-Requested-With": "XMLHttpRequest"}

    # Below minimum memory (31 MB) rejected with 422
    bad_mem = c.post(
        "/api/vms/",
        headers=csrf,
        json_body={"vmid": 110, "name": "tiny-invalid", "memory_mb": 31, "cores": 1},
    )
    assert bad_mem.status_code == 422

    # Minimum boundary memory_mb=32 accepted
    create_res = c.post(
        "/api/vms/",
        headers=csrf,
        json_body={
            "vmid": 110,
            "name": "micro-vm",
            "memory_mb": 32,
            "cores": 1,
            "disk_gb": 4,
            "bios": "ovmf",
            "machine": "q35",
            "cpu_type": "max",
            "bridge": "lulzbr0",
            "onboot": True,
        },
    )
    assert create_res.status_code == 201
    vm_data = create_res.json()
    assert vm_data["vmid"] == 110
    assert vm_data["memory_mb"] == 32
    assert vm_data["status"] == "stopped"
    assert vm_data["bios"] == "ovmf"
    assert vm_data["onboot"] is True

    # TOML file saved with strict 0o600 permissions
    toml_file = isolated_env / "config" / "vms" / "110.toml"
    assert toml_file.exists()
    assert stat.S_IMODE(toml_file.stat().st_mode) == 0o600

    # Duplicate VMID returns 409
    dup_res = c.post(
        "/api/vms/",
        headers=csrf,
        json_body={"vmid": 110, "name": "dup-vm", "memory_mb": 64, "cores": 1},
    )
    assert dup_res.status_code == 409

    # Update VM
    upd_res = c.put(
        "/api/vms/110",
        headers=csrf,
        json_body={"name": "micro-vm-renamed", "memory_mb": 128, "cores": 2, "onboot": False},
    )
    assert upd_res.status_code == 200
    assert upd_res.json()["name"] == "micro-vm-renamed"
    assert upd_res.json()["memory_mb"] == 128
    assert upd_res.json()["cores"] == 2

    # Start -> Running
    assert c.post("/api/vms/110/start", headers=csrf).status_code == 204
    assert c.get("/api/vms/110").json()["status"] == "running"

    # Reset while running
    assert c.post("/api/vms/110/reset", headers=csrf).status_code == 204
    assert 110 in fake_hv.resets

    # Delete while running must fail with 409
    assert c.delete("/api/vms/110", headers=csrf).status_code == 409

    # Stop -> Stopped -> Delete -> 404
    assert c.post("/api/vms/110/stop", headers=csrf).status_code == 204
    assert c.get("/api/vms/110").json()["status"] == "stopped"
    assert c.delete("/api/vms/110", headers=csrf).status_code == 204
    assert c.get("/api/vms/110").status_code == 404


# ---------------------------------------------------------------------------
# 4. LXC Containers CRUD + Start / Stop / Delete
# ---------------------------------------------------------------------------


def test_lxc_containers_crud_and_lifecycle(client: ASGITestClient, isolated_env: Path) -> None:
    csrf = {"X-Requested-With": "XMLHttpRequest"}

    # Create container
    create_res = client.post(
        "/api/containers/",
        headers=csrf,
        json_body={
            "ctid": 201,
            "name": "alpine-web",
            "template": "alpine-3.20",
            "memory_mb": 128,
            "cores": 2,
            "rootfs_gb": 4,
            "bridge": "lulzbr0",
            "ip_cidr": "10.0.0.50/24",
            "autostart": True,
            "unprivileged": True,
        },
    )
    assert create_res.status_code == 201
    ct = create_res.json()
    assert ct["ctid"] == 201
    assert ct["status"] == "stopped"
    assert ct["ip_cidr"] == "10.0.0.50/24"
    assert (isolated_env / "lxc" / "201" / "config").exists()

    # Duplicate CTID rejected with 409
    dup = client.post(
        "/api/containers/",
        headers=csrf,
        json_body={"ctid": 201, "name": "dup-ct"},
    )
    assert dup.status_code == 409

    # List & get
    listed = client.get("/api/containers/")
    assert listed.status_code == 200
    assert len(listed.json()) == 1

    # Start container
    assert client.post("/api/containers/201/start", headers=csrf).status_code == 204
    assert client.get("/api/containers/201").json()["status"] == "running"

    # Cannot delete while running
    assert client.delete("/api/containers/201", headers=csrf).status_code == 409

    # Stop & delete container
    assert client.post("/api/containers/201/stop", headers=csrf).status_code == 204
    assert client.get("/api/containers/201").json()["status"] == "stopped"
    assert client.delete("/api/containers/201", headers=csrf).status_code == 204
    assert client.get("/api/containers/201").status_code == 404


# ---------------------------------------------------------------------------
# 5. Node Telemetry & Latency (< 500ms)
# ---------------------------------------------------------------------------


def test_node_telemetry_schema_and_latency_under_500ms(client: ASGITestClient) -> None:
    start = time.perf_counter()
    res = client.get("/api/nodes/")
    elapsed_ms = (time.perf_counter() - start) * 1000.0

    assert res.status_code == 200
    assert elapsed_ms < 500.0, f"/api/nodes/ took {elapsed_ms:.2f} ms (>= 500 ms)"

    data = res.json()
    assert data["lulzvm_version"] == "2.0.0"
    assert data["hypervisor_mode"] in ("kvm", "tcg", "dev-simulated")
    assert isinstance(data["cpu_count"], int) and data["cpu_count"] >= 1
    assert isinstance(data["load_avg"], list) and len(data["load_avg"]) == 3
    assert data["mem_total_gb"] > 0
    assert data["disk_total_gb"] > 0


# ---------------------------------------------------------------------------
# 6. Storage Path Traversal, ISO-9660 Magic Bytes, Upload/Delete & Disks
# ---------------------------------------------------------------------------


def test_storage_path_traversal_and_magic_bytes_unit(tmp_path: Path) -> None:
    base = tmp_path / "images"
    base.mkdir()

    safe = resolve_safe_path(base, "ubuntu-24.04.iso")
    assert safe == base.resolve() / "ubuntu-24.04.iso"

    for bad_name in ("../escape.iso", "../../etc/passwd", "/etc/passwd", "sub\\file.iso", "bad\x00.iso", "."):
        with pytest.raises(ValueError):
            resolve_safe_path(base, bad_name)

    with pytest.raises(ValueError):
        validate_iso_magic_bytes(b"not an iso at all", "fake.iso")

    with pytest.raises(ValueError):
        validate_iso_magic_bytes(make_valid_iso_bytes(), "script.sh")

    validate_iso_magic_bytes(make_valid_iso_bytes(), "alpine.iso")


def test_storage_iso_upload_delete_and_disk_ops(client: ASGITestClient, isolated_env: Path) -> None:
    csrf = {"X-Requested-With": "XMLHttpRequest"}

    # Pools endpoint returns default local pool with disk usage
    pools_res = client.get("/api/storage/")
    assert pools_res.status_code == 200
    pools = pools_res.json()
    assert any(p["id"] == "local" and p["total_gb"] > 0 for p in pools)

    # Reject fake ISO magic bytes
    bad_body, bad_ct = build_multipart_upload("file", "malware.iso", b"MZ" + b"\x00" * 40000)
    bad_upload = client.post(
        "/api/storage/upload-iso",
        headers={**csrf, "Content-Type": bad_ct},
        body=bad_body,
    )
    assert bad_upload.status_code == 400
    assert not (isolated_env / "images" / "malware.iso").exists()

    # Reject traversal filename
    trav_body, trav_ct = build_multipart_upload("file", "../evil.iso", make_valid_iso_bytes())
    trav_upload = client.post(
        "/api/storage/upload-iso",
        headers={**csrf, "Content-Type": trav_ct},
        body=trav_body,
    )
    assert trav_upload.status_code == 400

    # Valid ISO-9660 upload succeeds
    valid_body, valid_ct = build_multipart_upload("file", "alpine-virt.iso", make_valid_iso_bytes())
    ok_upload = client.post(
        "/api/storage/upload-iso",
        headers={**csrf, "Content-Type": valid_ct},
        body=valid_body,
    )
    assert ok_upload.status_code == 201
    assert ok_upload.json()["filename"] == "alpine-virt.iso"

    # No leftover .part files
    images_dir = isolated_env / "images"
    assert not list(images_dir.glob("*.part"))
    assert "alpine-virt.iso" in client.get("/api/storage/isos").json()

    # Delete ISO
    assert client.delete("/api/storage/isos/alpine-virt.iso", headers=csrf).status_code == 204
    assert "alpine-virt.iso" not in client.get("/api/storage/isos").json()

    # Create and delete virtual disk (used by VM rollback flow)
    disk_res = client.post(
        "/api/storage/create-disk",
        headers=csrf,
        json_body={
            "pool_id": "local",
            "filename": "vm-105-disk-0.qcow2",
            "size_gb": 1,
            "format": "qcow2",
        },
    )
    assert disk_res.status_code == 201
    disk_path = Path(disk_res.json()["path"])
    assert disk_path.exists()
    assert stat.S_IMODE(disk_path.stat().st_mode) == 0o600

    assert client.delete("/api/storage/local/vm-105-disk-0.qcow2", headers=csrf).status_code == 204
    assert not disk_path.exists()


# ---------------------------------------------------------------------------
# 7. Network Interfaces & Bridges CRUD + Delete + Apply
# ---------------------------------------------------------------------------


def test_network_bridges_crud_validation_and_apply(client: ASGITestClient) -> None:
    csrf = {"X-Requested-With": "XMLHttpRequest"}

    ifaces_res = client.get("/api/network/interfaces")
    assert ifaces_res.status_code == 200
    assert isinstance(ifaces_res.json(), list)

    # Invalid CIDR rejected
    bad_br = client.post(
        "/api/network/bridges",
        headers=csrf,
        json_body={"bridges": [{"name": "lulzbr0", "address": "999.999.1.1/24", "interfaces": []}]},
    )
    assert bad_br.status_code == 422

    # Save valid bridges
    save_res = client.post(
        "/api/network/bridges",
        headers=csrf,
        json_body={
            "bridges": [
                {
                    "name": "lulzbr0",
                    "address": "192.168.100.1/24",
                    "autostart": True,
                    "interfaces": ["eth0"],
                }
            ]
        },
    )
    assert save_res.status_code == 200
    assert save_res.json()["count"] == 1

    bridges = client.get("/api/network/bridges").json()
    assert len(bridges) == 1
    assert bridges[0]["name"] == "lulzbr0"

    # Apply network with mocked ip commands
    with patch(
        "app.infrastructure.system.node_monitor.NetworkService._run_net_cmd",
        new=AsyncMock(return_value=(0, "", "")),
    ):
        apply_res = client.post("/api/network/apply", headers=csrf)
        assert apply_res.status_code == 200
        assert apply_res.json()["status"] == "ok"

    # Delete bridge & 404 on second delete
    del_res = client.delete("/api/network/bridges/lulzbr0", headers=csrf)
    assert del_res.status_code == 200
    assert client.get("/api/network/bridges").json() == []
    assert client.delete("/api/network/bridges/lulzbr0", headers=csrf).status_code == 404


# ---------------------------------------------------------------------------
# 8. QemuAdapter._build_cmd & _verify_qemu_pid
# ---------------------------------------------------------------------------


def test_qemu_adapter_build_cmd_disks_cdrom_ovmf_and_localhost_vnc(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    images_dir.mkdir(parents=True)
    adapter = QemuAdapter(
        run_dir=tmp_path / "run",
        log_dir=tmp_path / "log",
        images_dir=images_dir,
    )

    vm = VirtualMachine(
        vmid=150,
        name="debian-uefi",
        hardware=VMHardware(
            memory_mb=2048,
            cores=2,
            sockets=1,
            machine=MachineType.Q35,
            bios=BiosType.OVMF,
            disks=[
                DiskConfig(
                    id="scsi0",
                    bus=DiskBus.VIRTIO,
                    storage="local",
                    file="vm-150-disk-0.qcow2",
                    size_gb=20,
                )
            ],
            nics=[NICConfig(id="net0", model=NICModel.VIRTIO, bridge="lulzbr0", mac="52:54:00:12:34:56")],
        ),
        boot=BootConfig(cdrom="debian-12.iso"),
        options=VMOptions(onboot=True, tablet=True, vnc_port=5950),
    )

    cmd = adapter._build_cmd(vm, verify_files=False)
    joined = " ".join(cmd)

    assert cmd[0] == "qemu-system-x86_64"
    assert "-vnc" in cmd
    vnc_arg = cmd[cmd.index("-vnc") + 1]
    assert vnc_arg == "127.0.0.1:50"
    assert str(images_dir.resolve() / "vm-150-disk-0.qcow2") in joined
    assert str(images_dir.resolve() / "debian-12.iso") in joined
    assert "order=dc" in cmd
    assert "if=pflash,unit=0,format=raw,readonly=on" in joined
    assert f"ovmf-vars-{vm.vmid}.fd" in joined
    assert "tap150i0" in joined

    # Traversal inside disk or cdrom must raise ValueError
    vm_traversal = vm.model_copy(deep=True)
    vm_traversal.boot.cdrom = "../../etc/shadow"
    with pytest.raises(ValueError):
        adapter._build_cmd(vm_traversal, verify_files=False)


def test_qemu_adapter_verify_qemu_pid_and_stale_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    adapter = QemuAdapter(
        run_dir=tmp_path / "run",
        log_dir=tmp_path / "log",
        images_dir=tmp_path / "images",
    )

    assert adapter._verify_qemu_pid(0, 100) is False
    assert adapter._verify_qemu_pid(-5, 100) is False

    # Fake PID file pointing to non-QEMU process (our own PID) must return False and unlink PID file
    pid_file = adapter._get_pid_file(199)
    pid_file.write_text(str(os.getpid()), encoding="utf-8")
    assert adapter._verify_qemu_pid(os.getpid(), 199) is False
    assert adapter.is_running(199) is False
    assert not pid_file.exists()

    # Verify positive match when /proc/{pid}/cmdline belongs to qemu-system for this VMID
    fake_pid = 424242
    fake_proc_cmdline = tmp_path / "fake_cmdline"
    fake_proc_cmdline.write_bytes(
        b"/usr/bin/qemu-system-x86_64\x00-pidfile\x00/run/lulzvm/199.pid\x00-chardev\x00socket,id=charmonitor,path=/run/lulzvm/qmp-199.sock\x00"
    )

    real_open = open

    def _patched_open(file: Any, *args: Any, **kwargs: Any) -> Any:
        if str(file) == f"/proc/{fake_pid}/cmdline":
            return real_open(fake_proc_cmdline, *args, **kwargs)
        return real_open(file, *args, **kwargs)

    monkeypatch.setattr("os.kill", lambda pid, sig: None)
    monkeypatch.setattr("builtins.open", _patched_open)

    assert adapter._verify_qemu_pid(fake_pid, 199) is True
    assert adapter._verify_qemu_pid(fake_pid, 200) is False


# ---------------------------------------------------------------------------
# 9. Rate Limiter Middleware Verification
# ---------------------------------------------------------------------------


def test_rate_limiter_returns_429(isolated_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LULZVM_RATE_LIMIT_PER_MINUTE", "2")
    reset_dependency_caches()

    app = create_app()
    c = ASGITestClient(app)

    assert c.get("/api/health").status_code == 200
    assert c.get("/api/health").status_code == 200
    third = c.get("/api/health")
    assert third.status_code == 429
    assert "retry-after" in third.headers
