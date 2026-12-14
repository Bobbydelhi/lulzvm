import asyncio
import json
import logging
import os
import re
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from pathlib import Path

from app.errors import Conflict, LulzError, NotFound
from app.services.events import EventLog
from app.storage_repo import atomic_write

logger = logging.getLogger("lulzvm.tasks")
RETENTION = 1000
USER = "root@pam"
UPID_RE = re.compile(r"^UPID:[A-Za-z0-9._-]+:[0-9A-F]{8}:[0-9A-F]{8}:[0-9A-F]{8}:[a-z]+:[^:]*:root@pam:$")

TASK_TITLES = {
    "qmcreate": "VM {} - Create", "qmconfig": "VM {} - Update configuration", "qmdestroy": "VM {} - Destroy",
    "qmstart": "VM {} - Start", "qmstop": "VM {} - Stop", "qmshutdown": "VM {} - Shutdown",
    "qmreboot": "VM {} - Reboot", "vzcreate": "CT {} - Create", "vzstart": "CT {} - Start",
    "vzstop": "CT {} - Stop", "vzshutdown": "CT {} - Shutdown", "vzreboot": "CT {} - Reboot",
    "vzdestroy": "CT {} - Destroy", "vzconfig": "CT {} - Update configuration",
    "imgcreate": "Create disk {}", "imgupload": "Upload {}", "imgdelete": "Delete {}",
    "srvreload": "Apply network configuration",
}

LogFn = Callable[[str], None]
Operation = Callable[[LogFn], Awaitable[object]]


class TaskManager:
    def __init__(self, node: str, directory: Path, events: EventLog):
        self.node, self.dir, self.events = node, directory, events
        self._tasks: OrderedDict[str, dict] = OrderedDict()
        self._running: dict[str, asyncio.Task] = {}
        self._stopping = False

    @property
    def _index(self) -> Path:
        return self.dir / "index.jsonl"

    def load(self) -> None:
        """Restore history; anything left 'running' by a previous process was interrupted."""
        self.dir.mkdir(parents=True, exist_ok=True)
        if self._index.exists():
            for line in self._index.read_text().splitlines():
                try:
                    task = json.loads(line)
                    self._tasks[task["upid"]] = task
                    self._tasks.move_to_end(task["upid"])
                except (ValueError, KeyError):
                    continue
        for task in self._tasks.values():
            if task["status"] == "running":
                self._write_log(task["upid"], "TASK ERROR: interrupted by restart")
                task.update(status="stopped", exitstatus="interrupted by restart", endtime=int(time.time()))
        while len(self._tasks) > RETENTION:
            old, _ = self._tasks.popitem(last=False)
            self._log_path(old).unlink(missing_ok=True)
        atomic_write(self._index, "".join(json.dumps(t) + "\n" for t in self._tasks.values()).encode())

    def _log_path(self, upid: str) -> Path:
        # ":" is part of the UPID format but Windows rejects it in filenames.
        return self.dir / f"{upid.replace(':', '_')}.log"

    def _write_log(self, upid: str, line: str) -> None:
        with self._log_path(upid).open("a") as f:
            f.write(line + "\n")

    def _append_index(self, task: dict) -> None:
        with self._index.open("a") as f:
            f.write(json.dumps(task) + "\n")

    def active_ids(self) -> set[str]:
        return {t["id"] for t in self._tasks.values() if t["status"] == "running"}

    def _begin(self, type_: str, ident: str) -> dict:
        if ident in self.active_ids():
            raise Conflict(f"Another task is running for {ident}")
        self.dir.mkdir(parents=True, exist_ok=True)
        now = int(time.time())
        pstart = time.monotonic_ns() // 1000 & 0xFFFFFFFF
        while True:
            safe_id = re.sub(r"[^A-Za-z0-9._-]", "_", ident)[:64]
            upid = f"UPID:{self.node}:{os.getpid():08X}:{pstart:08X}:{now:08X}:{type_}:{safe_id}:{USER}:"
            if upid not in self._tasks:
                break
            pstart += 1
        task = {
            "upid": upid, "node": self.node, "pid": os.getpid(), "pstart": pstart, "starttime": now,
            "type": type_, "id": ident, "user": USER, "status": "running", "exitstatus": None, "endtime": None,
        }
        self._tasks[upid] = task
        self._append_index(task)
        vmid = int(ident) if ident.isascii() and ident.isdigit() else None
        self.events.add(type_, f"{TASK_TITLES[type_].format(ident)}: started", vmid=vmid, upid=upid)
        return task

    def _finish(self, task: dict, error: str | None) -> None:
        upid = task["upid"]
        self._write_log(upid, "TASK OK" if error is None else f"TASK ERROR: {error}")
        task.update(status="stopped", exitstatus=error or "OK", endtime=int(time.time()))
        self._append_index(task)
        title = TASK_TITLES[task["type"]].format(task["id"])
        vmid = int(task["id"]) if task["id"].isascii() and task["id"].isdigit() else None
        self.events.add(
            task["type"], f"{title}: {'finished' if error is None else 'failed: ' + error}",
            pri="info" if error is None else "error", vmid=vmid, upid=upid,
        )
        while len(self._tasks) > RETENTION + 100:
            old, _ = self._tasks.popitem(last=False)
            self._log_path(old).unlink(missing_ok=True)

    async def _execute(self, task: dict, op: Operation) -> object:
        upid = task["upid"]
        try:
            result = await op(lambda line: self._write_log(upid, line))
        except asyncio.CancelledError:
            self._finish(task, "interrupted by service shutdown" if self._stopping else "aborted by user")
            raise
        except Exception as exc:
            if not isinstance(exc, LulzError):
                logger.exception("Task %s crashed", upid)
            self._finish(task, str(exc) or exc.__class__.__name__)
            raise
        self._finish(task, None)
        return result

    def start(self, type_: str, ident: str, op: Operation) -> str:
        """Run `op` in the background; returns the UPID immediately."""
        task = self._begin(type_, ident)
        runner = asyncio.create_task(self._execute(task, op))
        self._running[task["upid"]] = runner
        runner.add_done_callback(lambda t: (self._running.pop(task["upid"], None), t.cancelled() or t.exception()))
        return task["upid"]

    async def run(self, type_: str, ident: str, op: Operation) -> object:
        """Run `op` inline but leave a finished task in the history; re-raises its error."""
        return await self._execute(self._begin(type_, ident), op)

    async def shutdown(self) -> None:
        """Cancel running operations and record them as interrupted; guests themselves are not touched."""
        self._stopping = True
        runners = list(self._running.values())
        for runner in runners:
            runner.cancel()
        await asyncio.gather(*runners, return_exceptions=True)

    async def wait(self, upid: str) -> None:
        runner = self._running.get(upid)
        if runner:
            await asyncio.wait([runner])

    def get(self, upid: str) -> dict:
        try:
            return self._tasks[upid]
        except KeyError:
            raise NotFound(f"Task {upid} not found") from None

    def all(self, *, vmid: int | None = None, errors: bool = False, active: bool = False) -> list[dict]:
        tasks = [
            t for t in reversed(self._tasks.values())
            if (vmid is None or t["id"] == str(vmid))
            and (not errors or t["exitstatus"] not in (None, "OK"))
            and (not active or t["status"] == "running")
        ]
        return sorted(tasks, key=lambda t: t["starttime"], reverse=True)

    def log(self, upid: str, start: int = 0, limit: int = 500) -> dict:
        self.get(upid)
        path = self._log_path(upid)
        lines = path.read_text().splitlines() if path.exists() else []
        return {
            "total": len(lines),
            "lines": [{"n": n, "t": t} for n, t in enumerate(lines[start:start + limit], start + 1)],
        }

    def cancel(self, upid: str) -> None:
        task = self.get(upid)
        runner = self._running.get(upid)
        if task["status"] != "running" or runner is None:
            raise Conflict("Task already finished or cannot be cancelled")
        runner.cancel()
