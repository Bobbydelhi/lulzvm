from typing import Literal

from fastapi import Query, Response

from app.routers import Router, S

router = Router(prefix="/api")


@router.get("/tasks")
async def list_tasks(
    s: S,
    response: Response,
    limit: int = Query(50, ge=1, le=500),
    start: int = Query(0, ge=0),
    vmid: int | None = None,
    errors: bool = False,
    source: Literal["all", "active"] = "all",
) -> list[dict]:
    tasks = s.tasks.all(vmid=vmid, errors=errors, active=source == "active")
    response.headers["X-Total-Count"] = str(len(tasks))
    return tasks[start:start + limit]


@router.get("/tasks/{upid}/status")
async def task_status(upid: str, s: S) -> dict:
    return s.tasks.get(upid)


@router.get("/tasks/{upid}/log")
async def task_log(upid: str, s: S, start: int = Query(0, ge=0), limit: int = Query(500, ge=1, le=5000)) -> dict:
    return s.tasks.log(upid, start, limit)


@router.delete("/tasks/{upid}", status_code=204)
async def cancel_task(upid: str, s: S) -> None:
    s.tasks.cancel(upid)


@router.get("/events")
async def events(s: S, since: int | None = None, limit: int = Query(100, ge=1, le=500)) -> dict:
    return s.events.since(since, limit)
