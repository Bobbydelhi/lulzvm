import asyncio
import shutil

from app.errors import Unavailable


async def run(*cmd: str, timeout: float = 120) -> tuple[int, str]:
    """Run a host command; returns (returncode, stdout+stderr)."""
    if shutil.which(cmd[0]) is None:
        raise Unavailable(f"'{cmd[0]}' is not installed on this host")
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except TimeoutError:
        proc.kill()
        await proc.wait()
        return 124, f"{cmd[0]} timed out after {timeout:.0f}s"
    return proc.returncode or 0, out.decode(errors="replace").strip()
