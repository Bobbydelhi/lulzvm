import os
import shutil
from pathlib import Path

from app.config import Settings


def _writable(path: Path) -> bool:
    return path.is_dir() and os.access(path, os.W_OK | os.X_OK)


def run_checks(settings: Settings, dev_fake: bool = False) -> dict[str, dict]:
    """Host prerequisites by name; `required` ones decide readiness. Paths and versions are never reported."""
    writable = {
        "config_dir": settings.config_dir, "data_dir": settings.data_dir, "run_dir": settings.run_dir,
    }
    checks = {name: {"ok": _writable(path), "required": True} for name, path in writable.items()}
    if not dev_fake:
        for tool in ("qemu-img", "qemu-system-x86_64", "ip"):
            checks[tool] = {"ok": shutil.which(tool) is not None, "required": True}
        checks["kvm"] = {"ok": os.access("/dev/kvm", os.R_OK | os.W_OK), "required": False}
        checks["lxc"] = {"ok": shutil.which("lxc-start") is not None, "required": False}
    return checks
