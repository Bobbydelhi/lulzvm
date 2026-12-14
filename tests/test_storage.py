import pytest
from conftest import iso_bytes, put_iso, svc

from app.services.storage import check_iso_header, safe_name
from app.errors import BadRequest


def test_traversal_and_hidden_names_rejected_by_unit_helpers():
    for bad in ("../x.iso", "a/b.iso", "a\\b.iso", ".hidden.iso", "..", "", "x\x00.iso"):
        with pytest.raises(BadRequest):
            safe_name(bad)
    assert safe_name("debian-12.iso") == "debian-12.iso"
    with pytest.raises(BadRequest):
        check_iso_header(b"\0" * 100)
    with pytest.raises(BadRequest):
        check_iso_header(b"\0" * 40000)
    check_iso_header(iso_bytes())


def test_upload_lists_and_deletes_iso(client):
    put_iso(client)
    r = client.post("/api/storage/local/upload", files={"file": ("other.iso", iso_bytes())})
    assert r.status_code == 201 and r.json()["size_bytes"] == 64 * 1024
    assert client.get("/api/storage/isos").json() == ["debian-12.iso", "other.iso"]
    items = client.get("/api/storage/local/content?content=iso").json()
    assert items[0]["volid"] == "local:iso/debian-12.iso" and items[0]["size"] > 0
    assert client.delete("/api/storage/isos/other.iso").status_code == 204
    assert client.delete("/api/storage/local/debian-12.iso").status_code == 204
    assert client.get("/api/storage/isos").json() == []
    assert client.delete("/api/storage/local/debian-12.iso").status_code == 404
    assert {t["type"] for t in client.get("/api/tasks").json()} == {"imgupload", "imgdelete"}


def test_upload_rejections(client):
    bad = client.post("/api/storage/upload-iso", files={"file": ("evil.iso", b"not an iso at all")})
    assert bad.status_code == 400
    assert client.post("/api/storage/upload-iso", files={"file": ("notes.txt", iso_bytes())}).status_code == 400
    assert client.post("/api/storage/upload-iso", files={"file": (".hidden.iso", iso_bytes())}).status_code == 400
    put_iso(client)
    assert client.post("/api/storage/upload-iso", files={"file": ("debian-12.iso", iso_bytes())}).status_code == 409
    assert client.get("/api/storage/missing/content").status_code == 404
    leftovers = [p.name for p in svc(client).storage.path("local").iterdir()]
    assert leftovers == ["debian-12.iso"]


def test_upload_size_limit(make_app):
    from fastapi.testclient import TestClient

    with TestClient(make_app(max_iso_upload_bytes=1024), headers={"X-Requested-With": "XMLHttpRequest"}) as c:
        assert c.post("/api/storage/upload-iso", files={"file": ("big.iso", iso_bytes())}).status_code == 400


def test_create_disk_never_overwrites(client):
    body = {"pool_id": "local", "filename": "data.qcow2", "size_gb": 1}
    r = client.post("/api/storage/create-disk", json=body)
    assert r.status_code == 201 and r.json()["status"] == "created" and r.json()["format"] == "qcow2"
    size = (svc(client).storage.path("local") / "data.qcow2").stat().st_size
    assert client.post("/api/storage/create-disk", json=body).status_code == 409
    assert (svc(client).storage.path("local") / "data.qcow2").stat().st_size == size
    for name in ("../escape.qcow2", "/etc/passwd", "a\\b"):
        assert client.post("/api/storage/create-disk", json={**body, "filename": name}).status_code == 422
    assert client.post("/api/storage/create-disk", json={**body, "pool_id": "nope"}).status_code == 404


def test_delete_blocked_while_referenced_by_vm(client):
    put_iso(client)
    client.post("/api/vms", json={"vmid": 100, "name": "vm", "cdrom": "debian-12.iso"})
    r = client.delete("/api/storage/local/debian-12.iso")
    assert r.status_code == 409 and "100" in r.json()["detail"]
    r = client.delete("/api/storage/local/vm-100-disk-0.qcow2")
    assert r.status_code == 409
    content = {i["name"]: i for i in client.get("/api/storage/local/content").json()}
    assert content["vm-100-disk-0.qcow2"]["vmid"] == 100 and content["vm-100-disk-0.qcow2"]["used_by"] == [100]
    assert content["debian-12.iso"]["content"] == "iso" and content["vm-100-disk-0.qcow2"]["content"] == "images"
    client.put("/api/vms/100", json={"cdrom": None})
    assert client.delete("/api/storage/local/debian-12.iso").status_code == 204


def test_pool_listing_shape(client):
    pool = client.get("/api/storage").json()[0]
    assert pool["id"] == "local" and pool["content"] == ["iso", "images"] and pool["total_gb"] > 0
