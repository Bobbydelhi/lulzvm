import shutil
import time
from pathlib import Path

from app.errors import OperationFailed
from app.models import Container
from app.runtime import run

# template id -> (lxc download dist, release, label)
TEMPLATES = {
    "debian-12-standard": ("debian", "bookworm", "Debian 12 (bookworm)"),
    "debian-11-standard": ("debian", "bullseye", "Debian 11 (bullseye)"),
    "ubuntu-24.04-standard": ("ubuntu", "noble", "Ubuntu 24.04 (noble)"),
    "ubuntu-22.04-standard": ("ubuntu", "jammy", "Ubuntu 22.04 (jammy)"),
    "alpine-3.20": ("alpine", "3.20", "Alpine 3.20"),
}
_MARK = "# lulzvm managed"
_MANAGED = (
    "lxc.uts.name", "lxc.cgroup2.memory.", "lxc.cgroup2.cpu.max", "lxc.net.0.", "lxc.start.auto",
)
CGROUP = Path("/sys/fs/cgroup")


def templates() -> list[dict]:
    return [
        {"template": k, "label": label, "dist": dist, "release": rel}
        for k, (dist, rel, label) in TEMPLATES.items()
    ]


def managed_config(ct: Container) -> str:
    mem = ct.memory_mb * 1024 * 1024
    lines = [
        _MARK,
        f"lxc.uts.name = {ct.name}",
        f"lxc.cgroup2.memory.max = {mem}",
        f"lxc.cgroup2.memory.swap.max = {mem}",
        f"lxc.cgroup2.cpu.max = {ct.cores * 100_000} 100000",
        "lxc.net.0.type = veth",
        f"lxc.net.0.link = {ct.bridge}",
        "lxc.net.0.flags = up",
        f"lxc.net.0.hwaddr = {ct.mac}",
        "lxc.net.0.name = eth0",
    ]
    if ct.ip_cidr != "dhcp":
        lines.append(f"lxc.net.0.ipv4.address = {ct.ip_cidr}")
    if ct.autostart:
        lines.append("lxc.start.auto = 1")
    return "\n".join(lines) + "\n"


def patch_config(existing: str, ct: Container) -> str:
    """Replace only the keys we manage; keep everything lxc-create generated."""
    kept = [
        line for line in existing.splitlines()
        if line.strip() != _MARK and not line.strip().startswith(_MANAGED)
    ]
    return "\n".join(kept).rstrip() + "\n\n" + managed_config(ct)


class LxcRuntime:
    def __init__(self, lxc_dir: Path):
        self.lxc_dir = lxc_dir
        self._cpu_last: dict[int, tuple[int, float]] = {}

    def available(self) -> bool:
        return shutil.which("lxc-start") is not None

    async def _lxc(self, *cmd: str, what: str, log) -> None:
        log(" ".join(cmd))
        rc, out = await run(*cmd, timeout=600)
        if rc != 0:
            raise OperationFailed(f"{what} failed: {out}")

    def write_config(self, ct: Container) -> None:
        path = self.lxc_dir / str(ct.ctid) / "config"
        if not path.parent.exists():
            return
        path.write_text(patch_config(path.read_text() if path.exists() else "", ct))
        path.chmod(0o600)

    async def states(self) -> dict[int, str]:
        if not self.available():
            return {}
        rc, out = await run("lxc-ls", "--fancy", "--fancy-format", "name,state", timeout=10)
        states = {}
        for line in out.splitlines()[1:] if rc == 0 else []:
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit():
                states[int(parts[0])] = "running" if parts[1] == "RUNNING" else "paused" if parts[1] == "FROZEN" else "stopped"
        return states

    async def create(self, ct: Container, log) -> None:
        dist, release, _ = TEMPLATES[ct.template]
        await self._lxc(
            "lxc-create", "-n", str(ct.ctid), "-t", "download", "--", "-d", dist, "-r", release, "-a", "amd64",
            what="lxc-create", log=log,
        )
        self.write_config(ct)

    async def start(self, ct: Container, log) -> None:
        self.write_config(ct)
        await self._lxc("lxc-start", "-n", str(ct.ctid), "-d", what="lxc-start", log=log)

    async def shutdown(self, ct: Container, log) -> None:
        await self._lxc("lxc-stop", "-n", str(ct.ctid), "-t", "30", what="lxc-stop", log=log)

    async def stop(self, ct: Container, log) -> None:
        await self._lxc("lxc-stop", "-n", str(ct.ctid), "-k", what="lxc-stop", log=log)

    async def reboot(self, ct: Container, log) -> None:
        await self._lxc("lxc-stop", "-n", str(ct.ctid), "-r", what="lxc-stop -r", log=log)

    async def destroy(self, ctid: int, log) -> None:
        if not (self.lxc_dir / str(ctid)).exists():
            return
        await self._lxc("lxc-destroy", "-n", str(ctid), what="lxc-destroy", log=log)

    def stats(self, ctid: int) -> dict:
        """cpu is in cores busy; falls back to zeros when the cgroup is not readable."""
        group = CGROUP / f"lxc.payload.{ctid}"
        try:
            usage = next(
                int(line.split()[1]) for line in (group / "cpu.stat").read_text().splitlines()
                if line.startswith("usage_usec")
            )
            mem = int((group / "memory.current").read_text())
            started = (group / "cgroup.events").stat().st_ctime
        except (OSError, ValueError, StopIteration):
            return {"cpu": 0.0, "mem": 0, "uptime": 0}
        now = time.monotonic()
        last = self._cpu_last.get(ctid)
        self._cpu_last[ctid] = (usage, now)
        cpu = (usage - last[0]) / 1e6 / (now - last[1]) if last and now > last[1] else 0.0
        return {"cpu": cpu, "mem": mem, "uptime": max(0, int(time.time() - started))}
