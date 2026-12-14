import asyncio
import json
from pathlib import Path

from app.errors import OperationFailed


class QMP:
    """Minimal QMP client: connect, negotiate, run commands."""

    def __init__(self, socket: Path, timeout: float = 10):
        self.socket, self.timeout = str(socket), timeout

    async def __aenter__(self):
        try:
            self._r, self._w = await asyncio.wait_for(
                asyncio.open_unix_connection(self.socket), self.timeout
            )
            await self._recv()  # greeting
            await self.execute("qmp_capabilities")
        except (OSError, TimeoutError) as exc:
            raise OperationFailed(f"Cannot talk to QMP socket {self.socket}: {exc}") from exc
        return self

    async def __aexit__(self, *_):
        self._w.close()

    async def _recv(self) -> dict:
        line = await asyncio.wait_for(self._r.readline(), self.timeout)
        if not line:
            raise OperationFailed("QMP connection closed unexpectedly")
        return json.loads(line)

    async def execute(self, command: str):
        self._w.write(json.dumps({"execute": command}).encode() + b"\n")
        await self._w.drain()
        while True:
            msg = await self._recv()
            if "return" in msg:
                return msg["return"]
            if "error" in msg:
                raise OperationFailed(f"QMP {command}: {msg['error'].get('desc', msg['error'])}")
