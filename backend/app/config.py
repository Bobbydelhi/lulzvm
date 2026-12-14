from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="LULZVM_", extra="ignore")

    host: str = "0.0.0.0"
    port: int = 8006
    log_level: str = "INFO"
    api_key: str = ""
    node_name: str = "lulzvm"
    dev_fake: bool = False
    max_iso_upload_bytes: int = 8 * 1024**3

    config_dir: Path = Path("/etc/lulzvm")
    data_dir: Path = Path("/var/lib/lulzvm")
    run_dir: Path = Path("/run/lulzvm")
    lxc_dir: Path = Path("/var/lib/lxc")
    static_dir: Path = Path(__file__).resolve().parents[2] / "static"

    @property
    def images_dir(self) -> Path:
        return self.data_dir / "images"

    @property
    def tasks_dir(self) -> Path:
        return self.data_dir / "tasks"

    @property
    def vm_dir(self) -> Path:
        """Per-VM persistent state (UEFI NVRAM, qemu log)."""
        return self.data_dir / "vms"
