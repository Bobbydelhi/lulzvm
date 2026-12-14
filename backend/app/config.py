from pathlib import Path
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="LULZVM_", extra="ignore")

    host: str = "127.0.0.1"
    port: int = Field(default=8006, ge=1, le=65535)
    log_level: str = "INFO"
    log_format: Literal["text", "json"] = "text"
    api_key: str = ""
    allow_no_auth: bool = False
    trusted_proxies: str = ""
    enable_docs: bool = False
    max_body_bytes: int = Field(default=1024 * 1024, ge=1024)
    node_name: str = "lulzvm"
    dev_fake: bool = False
    dev_seed: bool = False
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
