"""Application configuration loaded from LULZVM_* environment variables."""

import json
import os
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Annotated

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

try:
    from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

    _HAS_PYDANTIC_SETTINGS = True
except ImportError:
    BaseSettings = BaseModel  # type: ignore[misc, assignment]
    NoDecode = None
    SettingsConfigDict = None
    _HAS_PYDANTIC_SETTINGS = False


_DEFAULT_ORIGINS = ["http://localhost:8006", "http://127.0.0.1:8006"]
_STATIC_DIR = Path(__file__).resolve().parents[3] / "static"

if TYPE_CHECKING:
    _AllowedOriginsType = list[str]
elif _HAS_PYDANTIC_SETTINGS and NoDecode is not None:
    _AllowedOriginsType = Annotated[list[str], NoDecode]
else:
    _AllowedOriginsType = list[str]


def _parse_allowed_origins(value: object) -> list[str]:
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped:
            return []
        if stripped.startswith("["):
            parsed = json.loads(stripped)
            if isinstance(parsed, list):
                return [str(item).strip() for item in parsed if str(item).strip()]
        return [item.strip() for item in stripped.split(",") if item.strip()]
    if isinstance(value, (list, tuple, set)):
        return [str(item).strip() for item in value if str(item).strip()]
    raise ValueError("allowed_origins must be a list of origin strings")


class Settings(BaseSettings):
    """Runtime settings for lulzVM backend with LULZVM_* environment prefix."""

    if _HAS_PYDANTIC_SETTINGS and SettingsConfigDict is not None:
        model_config = SettingsConfigDict(
            env_prefix="LULZVM_",
            env_file=".env",
            env_file_encoding="utf-8",
            extra="ignore",
        )
    else:
        model_config = ConfigDict(extra="ignore")

    host: str = "0.0.0.0"
    port: int = Field(default=8006, ge=1, le=65535)
    log_level: str = "INFO"
    api_key: str = ""
    auth_required: bool = False
    strict_hypervisor: bool = False
    allowed_origins: _AllowedOriginsType = Field(
        default_factory=lambda: list(_DEFAULT_ORIGINS)
    )
    rate_limit_per_minute: int = Field(default=240, ge=0, le=100000)
    max_iso_upload_bytes: int = Field(default=8 * 1024 * 1024 * 1024, ge=1024)

    config_dir: Path = Path("/etc/lulzvm")
    data_dir: Path = Path("/var/lib/lulzvm")
    images_dir: Path = Path("/var/lib/lulzvm/images")
    run_dir: Path = Path("/run/lulzvm")
    log_dir: Path = Path("/var/log/lulzvm")
    lxc_dir: Path = Path("/var/lib/lxc")
    static_dir: Path = _STATIC_DIR

    @model_validator(mode="before")
    @classmethod
    def _load_env_fallback(cls, data: object) -> object:
        if _HAS_PYDANTIC_SETTINGS or not isinstance(data, dict):
            return data
        merged: dict[str, object] = dict(data)
        for field_name in cls.model_fields:
            if field_name not in merged:
                env_key = f"LULZVM_{field_name.upper()}"
                if env_key in os.environ:
                    merged[field_name] = os.environ[env_key]
        return merged

    @field_validator("allowed_origins", mode="before")
    @classmethod
    def _validate_allowed_origins(cls, value: object) -> list[str]:
        origins = _parse_allowed_origins(value)
        if "*" in origins:
            raise ValueError("Wildcard '*' is not permitted in allowed_origins")
        return origins

    @field_validator("log_level", mode="before")
    @classmethod
    def _normalize_log_level(cls, value: object) -> str:
        return str(value).strip().upper() or "INFO"

    @property
    def is_auth_enforced(self) -> bool:
        return self.auth_required or bool(self.api_key)


@lru_cache
def get_settings() -> Settings:
    """Return cached singleton Settings instance."""
    return Settings()
