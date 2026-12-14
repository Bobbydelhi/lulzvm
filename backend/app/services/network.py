import json
import logging
from pathlib import Path

import psutil

from app.errors import Conflict, NotFound, OperationFailed
from app.models import BridgeConfig
from app.runtime import netlink, run
from app.storage_repo import atomic_write, read_toml, write_toml

log = logging.getLogger("lulzvm.network")
_VIRTUAL = ("lo", "veth", "tap", "docker", "br-")


class NetworkService:
    def __init__(self, config_dir: Path, state_path: Path, bridge_users, runner=run, exists=netlink.link_exists):
        self.config_path = config_dir / "network.toml"
        self.state_path, self.bridge_users, self.runner, self.exists = state_path, bridge_users, runner, exists

    def bridges(self) -> list[BridgeConfig]:
        if not self.config_path.exists():
            return []
        try:
            return [BridgeConfig.model_validate(b) for b in read_toml(self.config_path).get("bridges", [])]
        except (OSError, ValueError) as exc:
            raise OperationFailed(f"Cannot read {self.config_path}: {exc}") from exc

    def bridge_defined(self, name: str) -> bool:
        """A bridge a guest can use: saved in the configuration (created by Apply) or already on the host."""
        try:
            return name in {b.name for b in self.bridges()} or self.exists(name)
        except OperationFailed:
            return self.exists(name)

    def save(self, bridges: list[BridgeConfig]) -> None:
        write_toml(self.config_path, {"bridges": [b.model_dump(mode="json", exclude_none=True) for b in bridges]})

    def upsert(self, bridge: BridgeConfig) -> BridgeConfig:
        self.save([b for b in self.bridges() if b.name != bridge.name] + [bridge])
        return bridge

    def delete(self, name: str) -> None:
        current = self.bridges()
        if name not in {b.name for b in current}:
            raise NotFound(f"Bridge '{name}' not found")
        if users := self.bridge_users(name):
            raise Conflict(f"Bridge '{name}' is used by guest {', '.join(map(str, users))}")
        self.save([b for b in current if b.name != name])

    def interfaces(self) -> list[dict]:
        addrs = psutil.net_if_addrs()
        out = []
        for name, stat in sorted(psutil.net_if_stats().items()):
            if name.startswith(_VIRTUAL) or netlink.is_bridge(name):
                continue
            ipv4 = next((a.address for a in addrs.get(name, []) if a.family.name == "AF_INET"), "")
            mac = next((a.address for a in addrs.get(name, []) if a.family.name == "AF_PACKET"), None)
            out.append({"name": name, "isup": stat.isup, "speed": max(0, stat.speed), "ip": ipv4, "mac": mac})
        return out

    def unified(self) -> list[dict]:
        ifaces = [
            {"iface": i["name"], "type": "eth", "active": i["isup"], "autostart": True,
             "address": i["ip"] or None, "bridge_ports": None, "speed": i["speed"], "mac": i["mac"]}
            for i in self.interfaces()
        ]
        bridges = [
            {"iface": b.name, "type": "bridge", "active": self.exists(b.name), "autostart": b.autostart,
             "address": b.address, "bridge_ports": " ".join(b.interfaces) or None,
             "used_by": self.bridge_users(b.name)}
            for b in self.bridges()
        ]
        return ifaces + bridges

    def _applied(self) -> set[str]:
        try:
            return set(json.loads(self.state_path.read_text()))
        except (OSError, ValueError):
            return set()

    async def apply(self, log_line) -> None:
        """Reconcile kernel bridges with the configuration, logging every command."""
        desired = [b for b in self.bridges() if b.autostart]
        failures = 0

        async def sh(*cmd: str) -> None:
            nonlocal failures
            log_line("$ " + " ".join(cmd))
            rc, out = await self.runner(*cmd)
            if out:
                log_line(out)
            if rc != 0:
                failures += 1
                log_line(f"command failed with exit code {rc}")

        for b in desired:
            if not self.exists(b.name):
                await sh("ip", "link", "add", "name", b.name, "type", "bridge")
            await sh("ip", "link", "set", b.name, "up")
            for port in b.interfaces:
                await sh("ip", "link", "set", port, "master", b.name)
                await sh("ip", "link", "set", port, "up")
            if b.address:
                await sh("ip", "addr", "replace", b.address, "dev", b.name)
        for stale in sorted(self._applied() - {b.name for b in desired}):
            if self.exists(stale):
                await sh("ip", "link", "set", stale, "down")
                await sh("ip", "link", "del", stale)
        atomic_write(self.state_path, json.dumps(sorted(b.name for b in desired)).encode())
        if failures:
            raise OperationFailed(f"{failures} network command(s) failed; see the task log")
