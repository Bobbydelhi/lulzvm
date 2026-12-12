"""Async QMP (QEMU Machine Protocol) client over Unix domain sockets."""

import asyncio
import json
import logging
import re
from collections.abc import Awaitable, Callable
from pathlib import Path
from types import TracebackType
from typing import Self

logger = logging.getLogger("lulzvm.qmp")

_SNAPSHOT_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_MIGRATE_TCP_RE = re.compile(
    r"^tcp:(?:(?P<ipv6>\[[0-9A-Fa-f:]+\])|(?P<host>[A-Za-z0-9][A-Za-z0-9.-]{0,252})):(?P<port>[0-9]{1,5})$"
)

EventHandler = Callable[[dict[str, object]], Awaitable[None]]


class QMPError(Exception):
    """Raised on QMP transport, protocol, or command errors."""


class QMPClient:
    MAX_MESSAGE_BYTES = 1024 * 1024  # 1 MiB

    def __init__(self, socket_path: str | Path):
        self.socket_path = str(socket_path)
        self._reader: asyncio.StreamReader | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._event_handlers: dict[str, EventHandler] = {}
        self._connected = False
        self._lock = asyncio.Lock()

    async def __aenter__(self) -> Self:
        await self.connect()
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        await self.disconnect()

    async def connect(self, timeout: float = 10.0) -> None:
        """Connect to the QMP Unix socket and negotiate capabilities."""
        async with self._lock:
            if self._connected:
                return
            try:
                self._reader, self._writer = await asyncio.wait_for(
                    asyncio.open_unix_connection(
                        self.socket_path,
                        limit=self.MAX_MESSAGE_BYTES,
                    ),
                    timeout=timeout,
                )
            except (FileNotFoundError, ConnectionRefusedError, TimeoutError, OSError) as exc:
                raise QMPError(f"Cannot connect to QMP socket {self.socket_path}: {exc}") from exc

            try:
                greeting = await self._recv_json()
                if "QMP" not in greeting:
                    raise QMPError(f"Invalid QMP greeting: {greeting}")

                await self._send_json({"execute": "qmp_capabilities"})
                response = await self._recv_json()
                if "error" in response:
                    raise QMPError(f"QMP capabilities negotiation failed: {response['error']}")

                self._connected = True
                logger.debug("QMP connected: %s", self.socket_path)
            except Exception:
                await self._close_transport()
                raise

    async def _close_transport(self) -> None:
        writer = self._writer
        self._reader = None
        self._writer = None
        self._connected = False
        if writer is not None:
            writer.close()
            try:
                await writer.wait_closed()
            except OSError as exc:
                logger.debug("Ignoring QMP writer close error: %s", exc)

    async def disconnect(self) -> None:
        async with self._lock:
            await self._close_transport()

    async def execute(
        self,
        command: str,
        arguments: dict[str, object] | None = None,
    ) -> object:
        """Execute a QMP command and return its 'return' payload."""
        async with self._lock:
            if not self._connected or self._writer is None or self._reader is None:
                raise QMPError("Not connected to QMP socket")

            msg: dict[str, object] = {"execute": command}
            if arguments is not None:
                msg["arguments"] = arguments

            await self._send_json(msg)

            while True:
                response = await self._recv_json()
                if "return" in response:
                    return response["return"]
                if "error" in response:
                    err = response["error"]
                    desc = err.get("desc", str(err)) if isinstance(err, dict) else str(err)
                    raise QMPError(f"QMP command error: {desc}")
                if "event" in response:
                    await self._dispatch_event(response)
                else:
                    logger.warning("Unexpected QMP response: %s", response)

    async def _send_json(self, data: dict[str, object]) -> None:
        if self._writer is None:
            raise QMPError("QMP transport is closed")
        payload = (json.dumps(data, separators=(",", ":")) + "\n").encode("utf-8")
        if len(payload) > self.MAX_MESSAGE_BYTES:
            raise QMPError("QMP outgoing payload exceeds 1 MiB limit")
        self._writer.write(payload)
        await self._writer.drain()

    async def _recv_json(self, timeout: float = 30.0) -> dict[str, object]:
        if self._reader is None:
            raise QMPError("QMP transport is closed")
        try:
            line = await asyncio.wait_for(self._reader.readline(), timeout=timeout)
        except asyncio.LimitOverrunError as exc:
            raise QMPError("QMP incoming message exceeds 1 MiB limit") from exc
        except TimeoutError as exc:
            raise QMPError("Timed out waiting for QMP response") from exc

        if not line:
            raise QMPError("QMP connection closed unexpectedly")
        if len(line) > self.MAX_MESSAGE_BYTES:
            raise QMPError("QMP incoming message exceeds 1 MiB limit")

        try:
            parsed = json.loads(line.decode("utf-8").strip())
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise QMPError(f"Malformed JSON from QMP socket: {exc}") from exc

        if not isinstance(parsed, dict):
            raise QMPError("Expected JSON object from QMP socket")
        return parsed

    async def _dispatch_event(self, event: dict[str, object]) -> None:
        event_name = str(event.get("event", ""))
        handler = self._event_handlers.get(event_name)
        if handler is not None:
            await handler(event)
        else:
            logger.debug("QMP event (unhandled): %s", event_name)

    def on_event(self, event_name: str) -> Callable[[EventHandler], EventHandler]:
        def decorator(fn: EventHandler) -> EventHandler:
            self._event_handlers[event_name] = fn
            return fn

        return decorator

    async def query_status(self) -> dict[str, object]:
        result = await self.execute("query-status")
        return result if isinstance(result, dict) else {}

    async def query_memory(self) -> dict[str, object]:
        result = await self.execute("query-memory-size-summary")
        return result if isinstance(result, dict) else {}

    async def query_cpus(self) -> list[object]:
        result = await self.execute("query-cpus-fast")
        return result if isinstance(result, list) else []

    async def query_block(self) -> list[object]:
        result = await self.execute("query-block")
        return result if isinstance(result, list) else []

    async def system_powerdown(self) -> None:
        await self.execute("system_powerdown")

    async def system_reset(self) -> None:
        await self.execute("system_reset")

    async def stop(self) -> None:
        await self.execute("stop")

    async def cont(self) -> None:
        await self.execute("cont")

    async def savevm(self, name: str) -> None:
        if not _SNAPSHOT_NAME_RE.fullmatch(name):
            raise ValueError(f"Invalid snapshot name: {name!r}")
        await self.execute("human-monitor-command", {"command-line": f"savevm {name}"})

    async def loadvm(self, name: str) -> None:
        if not _SNAPSHOT_NAME_RE.fullmatch(name):
            raise ValueError(f"Invalid snapshot name: {name!r}")
        await self.execute("human-monitor-command", {"command-line": f"loadvm {name}"})

    async def migrate(self, target_uri: str, live: bool = True) -> None:
        match = _MIGRATE_TCP_RE.fullmatch(target_uri)
        if match is None:
            raise ValueError("Migration URI must match 'tcp:<host>:<port>'")
        port = int(match.group("port"))
        if not (1 <= port <= 65535):
            raise ValueError(f"Migration TCP port out of range: {port}")

        if live:
            await self.execute(
                "migrate-set-capabilities",
                {
                    "capabilities": [
                        {"capability": "xbzrle", "state": True},
                        {"capability": "auto-converge", "state": True},
                    ]
                },
            )
        await self.execute("migrate", {"uri": target_uri})

    async def device_add(self, driver: str, device_id: str, **kwargs: object) -> None:
        args: dict[str, object] = {"driver": driver, "id": device_id, **kwargs}
        await self.execute("device_add", args)

    async def device_del(self, device_id: str) -> None:
        await self.execute("device_del", {"id": device_id})
