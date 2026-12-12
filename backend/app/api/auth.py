"""Authentication status router."""

from fastapi import APIRouter, Request

from app.core.config import get_settings
from app.core.guard import check_request_authenticated
from app.domain.models import AuthStatusResponse

router = APIRouter()


@router.get("/status", response_model=AuthStatusResponse)
def get_auth_status(request: Request) -> AuthStatusResponse:
    """Report current authentication mode and whether the request is authenticated."""
    settings = get_settings()
    enforced = settings.is_auth_enforced
    return AuthStatusResponse(
        auth_required=enforced,
        authenticated=check_request_authenticated(request),
        mode="api_key" if enforced else "lan_csrf",
    )
