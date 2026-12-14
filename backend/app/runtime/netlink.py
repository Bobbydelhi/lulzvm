from pathlib import Path

from app.errors import OperationFailed
from app.runtime import run

SYS_NET = Path("/sys/class/net")


def link_exists(name: str) -> bool:
    return (SYS_NET / name).exists()


def is_bridge(name: str) -> bool:
    return (SYS_NET / name / "bridge").is_dir()


async def attach_tap(tap: str, bridge: str, vlan: int = 0) -> None:
    """Enslave a qemu tap device to its bridge and bring it up."""
    steps = [("ip", "link", "set", tap, "master", bridge), ("ip", "link", "set", tap, "up")]
    if vlan:
        steps += [
            ("bridge", "vlan", "add", "dev", tap, "vid", str(vlan), "pvid", "untagged"),
            ("bridge", "vlan", "del", "dev", tap, "vid", "1"),
        ]
    for cmd in steps:
        rc, out = await run(*cmd)
        if rc != 0:
            raise OperationFailed(f"'{' '.join(cmd)}' failed: {out}")
