"""Node host telemetry API router."""

from typing import Annotated

from fastapi import APIRouter, Depends

from app.api.dependencies import get_node_monitor
from app.core.guard import require_api_key
from app.domain.models import NodeStatsResponse
from app.infrastructure.system.node_monitor import NodeMonitor

router = APIRouter(dependencies=[Depends(require_api_key)])
NodeMonitorDep = Annotated[NodeMonitor, Depends(get_node_monitor)]


@router.get("/", response_model=NodeStatsResponse)
async def get_node_stats(monitor: NodeMonitorDep) -> NodeStatsResponse:
    """Return non-blocking host telemetry metrics."""
    return await monitor.get_stats()
