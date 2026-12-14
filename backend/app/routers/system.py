from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.readiness import run_checks
from app.routers import Router, S
from app.security import is_authenticated

public = APIRouter()
router = Router(prefix="/api")


@public.get("/api/health")
def health() -> dict:
    return {"status": "ok"}


@public.get("/api/ready")
def ready(request: Request) -> JSONResponse:
    state = request.app.state
    checks = run_checks(state.settings, state.settings.dev_fake)
    checks["startup"] = {"ok": state.reconciled, "required": True}
    ok = all(c["ok"] for c in checks.values() if c["required"])
    return JSONResponse({"status": "ready" if ok else "not_ready", "checks": checks}, status_code=200 if ok else 503)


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
