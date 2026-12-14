from fastapi import Request
from fastapi.responses import JSONResponse


class LulzError(Exception):
    status = 500


class NotFound(LulzError):
    status = 404


class Conflict(LulzError):
    status = 409


class BadRequest(LulzError):
    status = 400


class Unavailable(LulzError):
    """qemu, lxc or iproute2 missing on the host."""

    status = 503


class OperationFailed(LulzError):
    status = 500


async def lulz_error_handler(_: Request, exc: LulzError) -> JSONResponse:
    return JSONResponse({"detail": str(exc)}, status_code=exc.status)


async def unhandled_error_handler(_: Request, exc: Exception) -> JSONResponse:
    return JSONResponse({"detail": "Internal server error"}, status_code=500)
