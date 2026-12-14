import asyncio
import json

import pytest

from app.errors import Conflict, OperationFailed
from app.services.events import EventLog
from app.services.tasks import UPID_RE, TaskManager
from conftest import post_ok

pytestmark = pytest.mark.anyio


def manager(tmp_path):
    tm = TaskManager("lulzvm", tmp_path / "tasks", EventLog("lulzvm"))
    tm.load()
    return tm


async def test_task_success_and_error_are_logged(tmp_path):
    tm = manager(tmp_path)

    async def ok(log):
        log("working")

    async def bad(log):
        raise OperationFailed("disk on fire")

    await tm.run("qmstart", "100", ok)
    with pytest.raises(OperationFailed):
        await tm.run("qmstop", "101", bad)
    done, failed = tm.all()[1], tm.all()[0]
    assert UPID_RE.match(done["upid"]) and done["exitstatus"] == "OK"
    assert failed["exitstatus"] == "disk on fire"
    assert [line["t"] for line in tm.log(done["upid"])["lines"]] == ["working", "TASK OK"]
    assert tm.log(failed["upid"])["lines"][-1]["t"] == "TASK ERROR: disk on fire"
    assert [e["pri"] for e in tm.events.since(None)["events"]][-1] == "error"


async def test_one_task_per_guest_at_a_time(tmp_path):
    tm = manager(tmp_path)
    gate = asyncio.Event()

    async def slow(log):
        await gate.wait()

    upid = tm.start("qmstart", "100", slow)
    with pytest.raises(Conflict):
        tm.start("qmstop", "100", slow)
    tm.start("qmstart", "101", slow)
    gate.set()
    await tm.wait(upid)
    assert tm.get(upid)["status"] == "stopped"
    tm.start("qmstop", "100", slow)


async def test_cancel_running_task(tmp_path):
    tm = manager(tmp_path)

    async def forever(log):
        await asyncio.sleep(60)

    upid = tm.start("qmshutdown", "100", forever)
    await asyncio.sleep(0)
    tm.cancel(upid)
    await tm.wait(upid)
    assert tm.get(upid)["exitstatus"] == "aborted by user"
    with pytest.raises(Conflict):
        tm.cancel(upid)


async def test_history_survives_restart_and_marks_interrupted(tmp_path):
    tm = manager(tmp_path)

    async def ok(log):
        pass

    await tm.run("qmstart", "100", ok)
    tm.start("qmstop", "101", lambda log: asyncio.sleep(60))
    restarted = manager(tmp_path)
    by_type = {t["type"]: t for t in restarted.all()}
    assert by_type["qmstart"]["exitstatus"] == "OK"
    assert by_type["qmstop"]["exitstatus"] == "interrupted by restart"
    assert restarted.log(by_type["qmstop"]["upid"])["lines"][-1]["t"].startswith("TASK ERROR")
    lines = (tmp_path / "tasks" / "index.jsonl").read_text().splitlines()
    assert all(json.loads(line)["status"] == "stopped" for line in lines)


def test_task_listing_filters_and_total_header(client):
    for vmid in (100, 101):
        client.post("/api/vms", json={"vmid": vmid, "name": f"vm{vmid}"})
    post_ok(client, "/api/vms/100/start")
    client.app.state.svc.runtime.fail_next = "boom"
    post_ok(client, "/api/vms/101/start")
    r = client.get("/api/tasks?limit=2")
    assert len(r.json()) == 2 and r.headers["x-total-count"] == "4"
    assert r.json()[0]["starttime"] >= r.json()[1]["starttime"]
    assert [t["id"] for t in client.get("/api/tasks?vmid=101").json()] == ["101", "101"]
    assert [t["exitstatus"] for t in client.get("/api/tasks?errors=true").json()] == ["boom"]
    assert client.get("/api/tasks?source=active").json() == []
    assert client.get("/api/tasks/UPID:nope/status").status_code == 404
    assert client.get("/api/tasks/UPID:nope/log").status_code == 404


def test_events_cursor(client):
    client.post("/api/vms", json={"vmid": 100, "name": "vm"})
    first = client.get("/api/events").json()
    assert first["last_id"] == len(first["events"]) >= 2
    post_ok(client, "/api/vms/100/start")
    later = client.get(f"/api/events?since={first['last_id']}").json()
    assert [e["tag"] for e in later["events"]] == ["qmstart", "qmstart"]
    assert later["events"][0]["id"] == first["last_id"] + 1
    assert client.get(f"/api/events?since={later['last_id']}").json()["events"] == []
