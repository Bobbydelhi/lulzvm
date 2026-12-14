from fastapi import APIRouter, Request

from app.routers import Router, S
from app.security import is_authenticated

public = APIRouter()
router = Router(prefix="/api")


@public.get("/api/health")
def health() -> dict:
    return {"status": "ok"}


@public.get("/api/auth/status")
def auth_status(request: Request) -> dict:
    required = bool(request.app.state.settings.api_key)
    return {
        "auth_required": required,
        "authenticated": is_authenticated(request),
        "mode": "api_key" if required else "lan_csrf",
    }


@router.get("/version")
async def version(s: S) -> dict:
    return await s.node.version()
