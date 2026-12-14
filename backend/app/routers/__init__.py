from typing import Annotated

from fastapi import APIRouter, Depends

from app.security import require_auth
from app.services import Services, svc

S = Annotated[Services, Depends(svc)]


class Router(APIRouter):
    """Every route is also served with a trailing slash (hidden from the schema)."""

    def __init__(self, **kwargs):
        super().__init__(dependencies=[Depends(require_auth)], **kwargs)

    def add_api_route(self, path: str, endpoint, **kwargs) -> None:
        super().add_api_route(path, endpoint, **kwargs)
        super().add_api_route(path + "/", endpoint, **{**kwargs, "include_in_schema": False})
