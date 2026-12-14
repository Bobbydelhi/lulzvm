from datetime import UTC, datetime

from app.errors import BadRequest, Conflict, LulzError, NotFound, Unavailable
from app.models import Container, CreateContainerRequest, UpdateContainerRequest
from app.runtime.lxc import TEMPLATES
from app.services.tasks import TaskManager
from app.storage_repo import TomlRepo

MiB = 1024 * 1024
GiB = 1024**3


class ContainerService:
    def __init__(self, repo: TomlRepo, runtime, tasks: TaskManager, other_ids, bridge_exists):
        self.repo, self.runtime, self.tasks, self.other_ids = repo, runtime, tasks, other_ids
        self.bridge_exists = bridge_exists

    def _require_bridge(self, name: str) -> None:
        if not self.bridge_exists(name):
            raise BadRequest(f"Bridge '{name}' does not exist: create it under Network and apply it first")

    def _get(self, ctid: int) -> Container:
        ct = self.repo.get(ctid)
        if ct is None:
            raise NotFound(f"Container {ctid} not found")
        return ct

    def _require_lxc(self) -> None:
        if not self.runtime.available():
            raise Unavailable("LXC is not installed on this host")

    def view(self, ct: Container, state: str = "stopped") -> dict:
        maxmem = ct.memory_mb * MiB
        live = {"cpu": 0.0, "mem": 0, "uptime": 0}
        if state != "stopped":
            raw = self.runtime.stats(ct.ctid)
            live = raw | {"cpu": min(1.0, max(0.0, raw["cpu"] / ct.cores)), "mem": min(raw["mem"], maxmem)}
        return {
            **ct.model_dump(mode="json", exclude={"mac"}), "status": state, "runtime": "lxc",
            "maxmem": maxmem, **live,
        }

    async def all(self) -> list[dict]:
        states = await self.runtime.states()
        return [self.view(ct, states.get(ct.ctid, "stopped")) for ct in self.repo.all()]

    async def get(self, ctid: int) -> dict:
        ct = self._get(ctid)
        return self.view(ct, (await self.runtime.states()).get(ctid, "stopped"))

    async def _state(self, ctid: int) -> str:
        return (await self.runtime.states()).get(ctid, "stopped")

    def create(self, req: CreateContainerRequest) -> str:
        self._require_lxc()
        if req.template not in TEMPLATES:
            raise BadRequest(f"Unknown template '{req.template}'; see /api/containers/templates")
        if req.ctid in self.repo.ids() | self.other_ids():
            raise Conflict(f"ID {req.ctid} is already in use by another guest")
        self._require_bridge(req.bridge)
        ct = Container(**req.model_dump(), created=datetime.now(UTC).isoformat())

        async def op(log):
            log(f"Creating container {ct.ctid} from {ct.template}")
            await self.runtime.create(ct, log)
            self.repo.save(ct)

        return self.tasks.start("vzcreate", str(ct.ctid), op)

    async def update(self, ctid: int, req: UpdateContainerRequest) -> dict:
        ct = self._get(ctid)
        if await self._state(ctid) != "stopped":
            raise Conflict(f"Container {ctid} must be stopped for this change")
        changes = {k: v for k, v in req.model_dump(exclude_unset=True).items() if v is not None}
        if "bridge" in changes:
            self._require_bridge(changes["bridge"])

        async def op(log):
            for key, value in changes.items():
                setattr(ct, key, value)
            self.repo.save(ct)
            self.runtime.write_config(ct)
            log(f"Updated: {', '.join(changes) or 'nothing'}")

        await self.tasks.run("vzconfig", str(ctid), op)
        return self.view(ct)

    async def start(self, ctid: int) -> str:
        self._require_lxc()
        ct = self._get(ctid)
        if await self._state(ctid) == "running":
            raise Conflict(f"Container {ctid} is already running")
        return self.tasks.start("vzstart", str(ctid), lambda log: self.runtime.start(ct, log))

    async def _running(self, ctid: int) -> Container:
        self._require_lxc()
        ct = self._get(ctid)
        if await self._state(ctid) != "running":
            raise Conflict(f"Container {ctid} is not running")
        return ct

    async def shutdown(self, ctid: int) -> str:
        ct = await self._running(ctid)
        return self.tasks.start("vzshutdown", str(ctid), lambda log: self.runtime.shutdown(ct, log))

    async def stop(self, ctid: int) -> str:
        ct = await self._running(ctid)
        return self.tasks.start("vzstop", str(ctid), lambda log: self.runtime.stop(ct, log))

    async def reboot(self, ctid: int) -> str:
        ct = await self._running(ctid)
        return self.tasks.start("vzreboot", str(ctid), lambda log: self.runtime.reboot(ct, log))

    async def delete(self, ctid: int) -> str:
        self._get(ctid)
        if await self._state(ctid) == "running":
            raise Conflict(f"Container {ctid} is running; stop it first")

        async def op(log):
            await self.runtime.destroy(ctid, log)
            self.repo.delete(ctid)

        return self.tasks.start("vzdestroy", str(ctid), op)

    async def autostart(self) -> None:
        if not self.runtime.available():
            return
        for ct in self.repo.all():
            if ct.autostart and await self._state(ct.ctid) != "running":
                try:
                    await self.tasks.wait(await self.start(ct.ctid))
                except LulzError:
                    continue
