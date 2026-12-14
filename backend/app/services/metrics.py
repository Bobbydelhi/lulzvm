import time
from collections import deque

from app.services.events import EventLog

RRD_POINTS = 360
RRD_INTERVAL = 10


class ResourceService:
    """Cluster-wide resource list (tree + summary tables) and the in-memory RRD rings."""

    def __init__(self, node, vms, cts, storage, tasks, events: EventLog):
        self.node, self.vms, self.cts, self.storage, self.tasks, self.events = node, vms, cts, storage, tasks, events
        self._last_status: dict[str, str] | None = None
        self._rings: dict[str, deque] = {}

    async def snapshot(self, kind: str | None = None) -> list[dict]:
        name = self.node.name
        status = await self.node.status()
        mem, root = status["memory"], status["rootfs"]
        items = [{
            "id": f"node/{name}", "type": "node", "node": name, "name": name, "status": "online",
            "cpu": status["cpu"], "maxcpu": status["cpuinfo"]["cpus"], "mem": mem["used"], "maxmem": mem["total"],
            "disk": root["used"], "maxdisk": root["total"], "uptime": status["uptime"],
        }]
        for vm in await self.vms.all():
            items.append({
                "id": f"qemu/{vm['vmid']}", "type": "qemu", "vmid": vm["vmid"], "name": vm["name"], "node": name,
                "status": vm["status"], "template": 0, "cpu": vm["cpu"], "maxcpu": vm["cores"] * vm["sockets"],
                "mem": vm["mem"], "maxmem": vm["maxmem"], "disk": 0,
                "maxdisk": sum(d["size_gb"] for d in vm["hardware"]["disks"]) * 1024**3, "uptime": vm["uptime"],
            })
        for ct in await self.cts.all():
            items.append({
                "id": f"lxc/{ct['ctid']}", "type": "lxc", "vmid": ct["ctid"], "name": ct["name"], "node": name,
                "status": ct["status"], "template": 0, "cpu": ct["cpu"], "maxcpu": ct["cores"], "mem": ct["mem"],
                "maxmem": ct["maxmem"], "disk": 0, "maxdisk": ct["rootfs_gb"] * 1024**3, "uptime": ct["uptime"],
            })
        for pool in self.storage.pools():
            view = self.storage.pool_view(pool)
            items.append({
                "id": f"storage/{name}/{pool.id}", "type": "storage", "storage": pool.id, "node": name,
                "status": "available" if pool.enabled else "disabled", "content": "iso,images",
                "disk": int(view.get("used_gb", 0) * 1024**3), "maxdisk": int(view.get("total_gb", 0) * 1024**3),
            })
        self._observe(items)
        return [i for i in items if kind in (None, i["type"])]

    def _observe(self, items: list[dict]) -> None:
        """Emit an event when a guest changes state outside of a task (crash, guest-initiated shutdown)."""
        current = {i["id"]: i["status"] for i in items if i["type"] in ("qemu", "lxc")}
        if self._last_status is not None:
            for ident, status in current.items():
                if ident in self._last_status and self._last_status[ident] != status:
                    kind, vmid = ident.split("/")
                    label = "VM" if kind == "qemu" else "CT"
                    self.events.add("status", f"{label} {vmid} is now {status}", vmid=int(vmid))
        self._last_status = current

    def next_id(self) -> int:
        used = self.vms.repo.ids() | self.cts.repo.ids() | {int(i) for i in self.tasks.active_ids() if i.isdigit()}
        return next(n for n in range(100, 1_000_000_000) if n not in used)

    async def sample(self) -> None:
        now = int(time.time())
        for item in await self.snapshot():
            if item["type"] in ("node", "qemu", "lxc"):
                key = "node" if item["type"] == "node" else item["id"]
                point = {"t": now, "cpu": round(item["cpu"], 4), "mem": item["mem"], "maxmem": item["maxmem"]}
                self._rings.setdefault(key, deque(maxlen=RRD_POINTS)).append(point)

    def rrd(self, key: str) -> dict:
        return {"interval": RRD_INTERVAL, "data": list(self._rings.get(key, ()))}
