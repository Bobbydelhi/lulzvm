import time
from collections import deque


class EventLog:
    """In-memory ring of the last 500 cluster events."""

    def __init__(self, node: str):
        self.node = node
        self._ring: deque[dict] = deque(maxlen=500)
        self._next = 1

    def add(self, tag: str, msg: str, pri: str = "info", vmid: int | None = None, upid: str | None = None) -> None:
        self._ring.append({
            "id": self._next, "time": int(time.time()), "node": self.node, "user": "root@pam",
            "pri": pri, "tag": tag, "vmid": vmid, "upid": upid, "msg": msg,
        })
        self._next += 1

    def since(self, since: int | None, limit: int = 100) -> dict:
        events = list(self._ring)
        picked = events[-limit:] if since is None else [e for e in events if e["id"] > since][:limit]
        return {"last_id": self._next - 1, "events": picked}
