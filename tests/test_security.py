import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from conftest import CSRF


def test_health_headers_and_csp(client):
    r = client.get("/api/health")
    assert r.json() == {"status": "ok"}
    assert r.headers["cache-control"] == "no-store"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "cdn.jsdelivr.net" not in r.headers["content-security-policy"]
    assert "script-src 'self';" in r.headers["content-security-policy"]


def test_static_frontend_is_served(client):
    r = client.get("/")
    assert r.status_code == 200 and "lulzVM" in r.text
    assert "cache-control" not in r.headers


def test_csrf_header_required_without_api_key(make_app):
    with TestClient(make_app()) as c:
        assert c.get("/api/vms").status_code == 200
        r = c.post("/api/vms", json={"vmid": 100, "name": "vm"})
        assert r.status_code == 403 and "detail" in r.json()
        assert c.post("/api/vms", json={"vmid": 100, "name": "vm"}, headers=CSRF).status_code == 201
        assert c.get("/api/auth/status").json() == {"auth_required": False, "authenticated": True, "mode": "lan_csrf"}


def test_api_key_enforcement(make_app):
    with TestClient(make_app(api_key="s3cret")) as c:
        assert c.get("/api/health").status_code == 200
        assert c.get("/api/vms").status_code == 401
        assert c.get("/api/vms", headers={"X-API-Key": "wrong"}).status_code == 401
        assert c.get("/api/vms", headers={"X-API-Key": "s3cret"}).status_code == 200
        assert c.get("/api/vms", headers={"Authorization": "Bearer s3cret"}).status_code == 200
        assert c.get("/api/auth/status").json() == {"auth_required": True, "authenticated": False, "mode": "api_key"}
        status = c.get("/api/auth/status", headers={"X-API-Key": "s3cret"}).json()
        assert status["authenticated"] is True
        r = c.post("/api/vms", json={"vmid": 100, "name": "vm"}, headers={"X-API-Key": "s3cret"})
        assert r.status_code == 201
        assert c.post("/api/vms/100/start").status_code == 401


def test_hsts_only_with_trusted_proxy_and_forwarded_https(make_app):
    with TestClient(make_app()) as c:
        r = c.get("/api/health")
        assert "strict-transport-security" not in r.headers

    with TestClient(make_app(trusted_proxies="testclient")) as c:
        r = c.get("/api/health")
        assert "strict-transport-security" not in r.headers, "no X-Forwarded-Proto: no HSTS"
        r = c.get("/api/health", headers={"X-Forwarded-Proto": "https"})
        assert r.headers["strict-transport-security"] == "max-age=31536000; includeSubDomains"
        r = c.get("/api/health", headers={"X-Forwarded-Proto": "http"})
        assert "strict-transport-security" not in r.headers

    with TestClient(make_app(trusted_proxies="10.0.0.1")) as c:
        r = c.get("/api/health", headers={"X-Forwarded-Proto": "https"})
        assert "strict-transport-security" not in r.headers, "untrusted proxy IP: no HSTS"


def test_errors_are_json_with_detail(client):
    for r in (
        client.get("/api/vms/424242"),
        client.get("/api/nope"),
        client.post("/api/vms", json={}),
        client.get("/api/vms/abc"),
        client.get("/api/tasks/bogus/status"),
    ):
        assert r.status_code in (404, 422)
        assert r.headers["content-type"].startswith("application/json")
        assert "detail" in r.json()


def test_vnc_websocket_auth_and_proxy(make_app):
    with TestClient(make_app(api_key="k"), headers={"X-Requested-With": "XMLHttpRequest", "X-API-Key": "k"}) as c:
        c.post("/api/vms", json={"vmid": 100, "name": "vm"})
        upid = c.post("/api/vms/100/start").json()["upid"]
        from conftest import wait_task

        wait_task(c, upid)
        anonymous = {"X-API-Key": ""}
        with pytest.raises(WebSocketDisconnect) as exc, c.websocket_connect("/api/vms/100/vnc", headers=anonymous):
            pass
        assert exc.value.code == 1008
        proto = ["binary", "bearer.k"]
        with c.websocket_connect("/api/vms/100/vnc", subprotocols=proto, headers=anonymous) as ws:
            assert ws.accepted_subprotocol == "binary"
            assert ws.receive_bytes() == b"RFB 003.008\n"
        with c.websocket_connect("/api/vms/100/vnc", subprotocols=proto, headers=anonymous) as ws:
            ws.receive_bytes()
            ws.close()


def test_vnc_of_stopped_vm_closes(client):
    client.post("/api/vms", json={"vmid": 100, "name": "vm"})
    with client.websocket_connect("/api/vms/100/vnc") as ws:
        with pytest.raises(WebSocketDisconnect) as exc:
            ws.receive_bytes()
        assert exc.value.code == 1011
